import type { DatabaseSync } from 'node:sqlite';

// The only input schema is v58. Never infer ownership of third-party columns.
export const profileColumns = [
  'protocol','awg_port','subnet','server_public_key','server_private_key','preshared_key',
  'jc','jmin','jmax','s1','s2','s3','s4','h1','h2','h3','h4','i1','i2','i3','i4','i5',
  'header_protection_key','extra_params','awg_version','container_name','iface','conf_path',
  'awg_tool','managed_by','needs_sync','needs_apply','deployed_port','last_error','fail_count',
  'sub_name','sub_order','node_awg_go','node_awg_tools','node_image','node_image_created',
  'node_info_at','probe_port','stub_port','stub_token','reality_sni','reality_dest',
  'reality_short_ids','xray_flow','xray_fingerprint','xray_transport','xhttp_path','xhttp_mode',
  'cdn_enabled','cdn_domain','cdn_port','cdn_address','cdn_zone','cdn_record','cdn_origin_ip',
  'cdn_cert','cdn_key','cdn_expires_at','cdn_error','extra_ports','extra_ports_hash',
  'extra_ports_error','applied_baseline','last_peer_sync','agent_plugin_id',
] as const;

const hostColumns = [
  'name','host','ssh_port','ssh_user','ssh_password','ssh_key','host_key','last_seen','created_at',
  'remote_panel_id','remote_node_id','country','rustdesk_public_key','monitor_status','monitor_fail_count',
  'monitor_error','tags','host_id',
];

interface Column {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
}

// Also used by the upgrade preflight for databases from the last release.
export const legacyProfileCondition = `protocol<>'' OR deployed_port IS NOT NULL OR server_private_key IS NOT NULL
    OR server_public_key IS NOT NULL OR preshared_key IS NOT NULL OR cdn_key IS NOT NULL
    OR remote_panel_id IS NOT NULL OR agent_plugin_id IS NOT NULL OR status<>'uninstalled'`;

export function separateProfiles(db: DatabaseSync) {
  const columns = db.prepare('PRAGMA table_info(servers)').all() as unknown as Column[];
  const fields = ['status', ...profileColumns].map(name => {
    const column = columns.find(c => c.name === name);
    if (!column || !['INTEGER','TEXT'].includes(column.type)) throw new Error('Проверьте схему servers.' + name);
    return column;
  });
  const names = fields.map(c => c.name).join(',');
  const definition = fields.map(c => c.name + ' ' + c.type + (c.notnull ? ' NOT NULL' : '') +
    (c.dflt_value === null ? '' : ' DEFAULT (' + c.dflt_value + ')')).join(',\n');
  // Preserve *all* prepared/imported profiles, including inactive ones, and their original IDs.
  // Empty protocol is the explicit unassigned marker introduced in 0.3.66.
  const source = `${legacyProfileCondition}
    OR EXISTS (SELECT 1 FROM clients WHERE clients.server_id=servers.id)`;
  db.exec(`
    CREATE TABLE vpn_profiles (
      server_id INTEGER PRIMARY KEY REFERENCES servers(id) ON DELETE CASCADE,
      ${definition}
    );
    INSERT INTO vpn_profiles(server_id,${names}) SELECT id,${names} FROM servers WHERE ${source};
  `);
  const mismatch = db.prepare(`SELECT id,${names} FROM servers WHERE ${source}
    EXCEPT SELECT server_id,${names} FROM vpn_profiles LIMIT 1`).get();
  if (mismatch) throw new Error('Проверка переноса профилей не пройдена');
  // Keep the original table, root page, sqlite_sequence, FKs, and inventory triggers.
  db.exec('DROP INDEX server_agent_plugin');
  for (const name of profileColumns) db.exec('ALTER TABLE servers DROP COLUMN ' + name);
  // Some older non-protocol plugins project servers.status in their list queries.
  // Its service-specific value now belongs exclusively to vpn_profiles.
  db.exec("UPDATE servers SET status='uninstalled' WHERE status<>'uninstalled'");

  const hostFields = hostColumns.filter(name => columns.some(c => c.name === name));
  const assignments = (names: string[]) => names.map(k => k + '=NEW.' + k).join(',');
  const changed = (names: string[]) => names.map(k => 'OLD.' + k + ' IS NOT NEW.' + k).join(' OR ');
  const fallback = (c: Column) => ['protocol','subnet','container_name','iface','conf_path','awg_tool'].includes(c.name) ? "''" : c.name === 'status' ? "'uninstalled'" :
    ['needs_apply','needs_sync','awg_port','cdn_enabled'].includes(c.name) ? '0' : null;
  const projection = fields.map(c => fallback(c) === null ? 'p.' + c.name :
    'COALESCE(p.' + c.name + ',' + fallback(c) + ') AS ' + c.name);
  // The host and the old API may need a combined projection, never a second stored copy.
  // Both views are explicitly named. Direct SQL against servers reads only the host.
  db.exec(`
    CREATE VIEW server_records AS SELECT s.id,${hostFields.map(k=>'s.'+k).join(',')},${projection.join(',')}
      FROM servers s LEFT JOIN vpn_profiles p ON p.server_id=s.id;
    CREATE VIEW vpn_nodes AS SELECT * FROM server_records WHERE protocol<>'';
    -- v52 required a single worker of each type per host. Enforce it on both
    -- sides of the join, including reconnection of a previously revoked host.
    CREATE INDEX server_agent_plugin ON vpn_profiles(agent_plugin_id) WHERE agent_plugin_id IS NOT NULL;
    CREATE TRIGGER vpn_worker_host AFTER UPDATE OF host_id ON servers
      WHEN NEW.host_id IS NOT NULL AND NEW.host_id IS NOT OLD.host_id BEGIN
        SELECT RAISE(ABORT,'agent worker already assigned') WHERE EXISTS (
          SELECT 1 FROM server_records peer JOIN vpn_profiles p ON p.server_id=NEW.id
          WHERE peer.host_id=NEW.host_id AND peer.id<>NEW.id AND peer.agent_plugin_id=p.agent_plugin_id);
      END;
    CREATE TRIGGER vpn_node_update INSTEAD OF UPDATE ON vpn_nodes BEGIN
      SELECT CASE WHEN NEW.id IS NOT OLD.id OR NEW.protocol='' THEN RAISE(ABORT,'invalid profile change') END;
      UPDATE servers SET ${assignments(hostFields)} WHERE id=OLD.id AND (${changed(hostFields)});
      UPDATE vpn_profiles SET ${assignments(fields.map(c=>c.name))} WHERE server_id=OLD.id;
    END;
    CREATE TRIGGER vpn_node_delete INSTEAD OF DELETE ON vpn_nodes BEGIN
      DELETE FROM servers WHERE id=OLD.id;
    END;
  `);
  for (const [name, event] of [['insert','INSERT'],['update','UPDATE OF agent_plugin_id,server_id']]) {
    db.exec(`CREATE TRIGGER vpn_worker_${name} AFTER ${event} ON vpn_profiles
      WHEN NEW.agent_plugin_id IS NOT NULL BEGIN
        SELECT RAISE(ABORT,'agent worker already assigned') WHERE EXISTS (
          SELECT 1 FROM server_records peer JOIN servers s ON s.id=NEW.server_id
          WHERE peer.id<>NEW.server_id AND peer.host_id=s.host_id AND peer.agent_plugin_id=NEW.agent_plugin_id);
      END`);
  }
  if (db.prepare('PRAGMA foreign_key_check(vpn_profiles)').get()) throw new Error('Нарушена связь профиля и сервера');

  // Record only installations which previously required compatibility routes.
  db.exec(`
    CREATE TABLE plugin_module_cache (
      digest TEXT PRIMARY KEY, content BLOB NOT NULL
    );
    CREATE TABLE plugin_module_legacy (
      plugin_id TEXT PRIMARY KEY, descriptor TEXT
    );
    INSERT OR IGNORE INTO plugin_module_legacy(plugin_id)
      SELECT id FROM installed_plugins WHERE enabled=1 AND id IN ('amneziawg','vless-reality');
    INSERT OR IGNORE INTO plugin_module_legacy(plugin_id)
      SELECT CASE WHEN protocol='vless' THEN 'vless-reality' ELSE 'amneziawg' END FROM vpn_profiles;
    INSERT OR IGNORE INTO plugin_module_legacy(plugin_id)
      SELECT 'amneziawg' WHERE NOT EXISTS (SELECT 1 FROM plugin_module_legacy)
      AND (EXISTS (SELECT 1 FROM subscribers) OR EXISTS (SELECT 1 FROM bridges)
        OR EXISTS (SELECT 1 FROM partners) OR EXISTS (SELECT 1 FROM remote_panels));
  `);
}
