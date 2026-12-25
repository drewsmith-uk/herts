import { createHash } from 'node:crypto';
import type { Store } from './store.js';
import type { PluginRegistry } from './plugins/registry.js';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('base64url');

interface Versions {
  contexts: string;
  sessionSettings: string;
  hiddenConversations: string;
  bindings: string;
  catalogue: number;
  plugins: Record<string, string>;
}

export function pluginVersion(plugins: PluginRegistry, id: string) {
  const { generation, revision, schemaVersion } = plugins.storage.metadata(id);
  return `${generation}.${revision}.${schemaVersion}`;
}

// Keep only version numbers and hashes. A missing token requests a complete copy.
export function stateSync(store: Store, plugins: PluginRegistry) {
  const recent = new Map<string, Versions>();
  return (token: string) => {
    const core = store.coreSnapshot(), bindings = Object.fromEntries(store.bindings()), catalogue = plugins.catalogue();
    const versions: Versions = {
      contexts: digest(core.contexts), hiddenConversations: digest(core.hiddenConversations),
      sessionSettings: digest(core.sessionSettings), bindings: digest(bindings), catalogue: catalogue.revision,
      plugins: Object.fromEntries(catalogue.entries.map(({ manifest }) => [manifest.id, pluginVersion(plugins, manifest.id)])),
    };
    const previous = recent.get(token);
    const base = previous?.catalogue === catalogue.revision ? previous : undefined;
    const stateToken = digest([store.activity.generation, core.revision, versions]);
    recent.set(stateToken, versions);
    if (recent.size > 64) recent.delete(recent.keys().next().value!);
    const changed = Object.keys(versions.plugins).filter(id => base?.plugins[id] !== versions.plugins[id]);
    return {
      stateToken, baseToken: base ? token : undefined,
      snapshot: { revision: core.revision,
        ...(base?.contexts === versions.contexts ? {} : { contexts: core.contexts }),
        ...(base?.sessionSettings === versions.sessionSettings ? {} : { sessionSettings: core.sessionSettings }),
        ...(base?.hiddenConversations === versions.hiddenConversations ? {} : { hiddenConversations: core.hiddenConversations }) },
      ...(base?.bindings === versions.bindings ? {} : { bindings }),
      ...(!base || changed.length ? { plugins: catalogue } : {}),
      pluginData: Object.fromEntries(changed.map(id => [id, plugins.storage.data(id)])),
    };
  };
}
