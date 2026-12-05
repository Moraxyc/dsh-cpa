import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import vm from 'node:vm'

interface RegisteredSlot {
  name: string
  id?: string
  key?: string
  order?: number
}

interface SecretRegistration {
  field: string
  write(value: string): Promise<boolean>
}

interface ConfigPatch {
  op: string
  path: readonly string[]
  value: string
}

interface MockConfigFormScope {
  mutate(patch: readonly ConfigPatch[]): Promise<boolean>
}

interface MockClientContext {
  configForms: {
    get(ns: string): MockConfigFormScope
    describe(): { subscribe(listener: () => void): () => void; getSnapshot(): { view?: { namespaces?: [] } } }
    whileServed(namespaces: readonly string[], callback: () => () => void): () => void
  }
  slots: {
    inject(key: string, callback: () => () => void): () => void
    register(options: RegisteredSlot): () => void
  }
  effect(callback: () => () => void | Promise<void>): void
}

interface ClientModulePlugin {
  name: string
  inject: readonly string[]
  apply(ctx: MockClientContext): void
}

interface MockPrimitives {
  Button: () => null
  Modal: () => null
  Pill: () => null
  SettingsForm: () => null
  SettingsFormModel: new (
    scope: MockConfigFormScope,
    fields: readonly { field: string }[],
    secrets: readonly SecretRegistration[],
  ) => MockSettingsFormModelHandle
  SettingsSecretField: () => null
  SettingsValueField: () => null
  StateDot: () => null
  Tooltip: () => null
  settingsNumberField: (field: string) => { field: string }
  settingsTextField: (field: string) => { field: string }
  useDismissOnOutsidePointer: () => void
}

interface MockSettingsFormModelHandle {
  bind<T>(select: () => T): { set(value: T): void }
  shell(): { writable: boolean; saving: boolean }
  field(): { text: string }
  actions(): { edit(): void; save(): void; discard(): void; resetField(): void }
  dispose(): void
}

interface EmptyModule {
  default?: never
}

type ModuleRequire = (id: string) => MockPrimitives | EmptyModule
type PluginFactory = (require: ModuleRequire) => ClientModulePlugin

describe('client/bundle', () => {
  it('registers plugins.bundle.config for dsh-cpa and returns boolean from secret writes', async () => {
    const source = await readFile(resolve('lib/client.js'), 'utf8')
    let registeredFactory: PluginFactory | undefined
    const sandbox = {
      window: {
        __ModuleLoader__: {
          load(entry: { id: string; factory: PluginFactory }) {
            if (entry.id === 'dsh-cpa') registeredFactory = entry.factory
          },
        },
      },
      document: {
        querySelector: () => null,
        createElement: () => ({ id: '', textContent: '', dataset: {} }),
        head: { appendChild: () => {} },
      },
    }
    vm.runInNewContext(source, sandbox)
    assert.ok(registeredFactory !== undefined)

    let capturedSecrets: readonly SecretRegistration[] = []
    class MockSettingsFormModel implements MockSettingsFormModelHandle {
      constructor(
        _scope: MockConfigFormScope,
        _fields: readonly { field: string }[],
        secrets: readonly SecretRegistration[],
      ) {
        capturedSecrets = secrets
      }

      bind<T>(select: () => T) {
        void select
        return { set: (_value: T) => {} }
      }

      shell() {
        return { writable: true, saving: false }
      }

      field() {
        return { text: '' }
      }

      actions() {
        return { edit: () => {}, save: () => {}, discard: () => {}, resetField: () => {} }
      }

      dispose(): void {}
    }

    const primitives: MockPrimitives = {
      Button: () => null,
      Modal: () => null,
      Pill: () => null,
      SettingsForm: () => null,
      SettingsFormModel: MockSettingsFormModel,
      SettingsSecretField: () => null,
      SettingsValueField: () => null,
      StateDot: () => null,
      Tooltip: () => null,
      settingsNumberField: (field: string) => ({ field }),
      settingsTextField: (field: string) => ({ field }),
      useDismissOnOutsidePointer: () => {},
    }

    const plugin = registeredFactory((id: string) => {
      if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitives
      return {}
    })
    assert.equal(plugin.name, 'dsh-cpa')

    const registeredSlots: RegisteredSlot[] = []
    let mutateResult = true
    const mutateCalls: Array<readonly ConfigPatch[]> = []
    const ctx: MockClientContext = {
      configForms: {
        get: () => ({
          mutate: async patch => {
            mutateCalls.push(patch)
            return mutateResult
          },
        }),
        describe: () => ({
          subscribe: () => () => {},
          getSnapshot: () => ({ view: { namespaces: [] } }),
        }),
        whileServed: (_namespaces, callback) => callback(),
      },
      slots: {
        inject: (_key, callback) => callback(),
        register: options => {
          registeredSlots.push(options)
          return () => {}
        },
      },
      effect: callback => {
        void callback()
      },
    }

    plugin.apply(ctx)

    assert.equal(
      registeredSlots.some(slot => slot.name === 'plugins.bundle.config' && slot.key === 'dsh-cpa'),
      true,
    )
    assert.equal(
      registeredSlots.some(slot => slot.name === 'plugins.item'),
      false,
    )
    assert.equal(
      registeredSlots.some(slot => slot.name === 'conversation.composer.dock' && slot.id === 'cpa'),
      true,
    )

    const apiKeySecret = capturedSecrets.find(secret => secret.field === 'externalApiKey')
    const mgmtKeySecret = capturedSecrets.find(secret => secret.field === 'externalManagementKey')
    assert.ok(apiKeySecret !== undefined)
    assert.ok(mgmtKeySecret !== undefined)
    assert.equal(await apiKeySecret.write('sk-new'), true)
    mutateResult = false
    assert.equal(await mgmtKeySecret.write('mgmt-new'), false)
    assert.deepEqual(structuredClone(mutateCalls), [
      [{ op: 'set', path: ['externalApiKey'], value: 'sk-new' }],
      [{ op: 'set', path: ['externalManagementKey'], value: 'mgmt-new' }],
    ])
  })
})
