import type { DatabaseSync } from 'node:sqlite';

export const ARCHITECTURE_SCHEMA_VERSION = 14;

export const ARCHITECTURE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS workspaces (
  workspace_id   TEXT PRIMARY KEY CHECK (length(workspace_id) > 0),
  project_id     INTEGER NOT NULL CHECK (project_id > 0),
  kind           TEXT NOT NULL CHECK (kind IN ('baseline', 'session-worktree')),
  admin_name     TEXT,
  session_id     TEXT,
  canonical_path TEXT NOT NULL CHECK (length(canonical_path) > 0),
  branch         TEXT,
  base_commit    TEXT,
  head_commit    TEXT,
  state          TEXT NOT NULL DEFAULT 'active'
                   CHECK (state IN ('active', 'orphaned', 'deleting')),
  dirty          INTEGER NOT NULL DEFAULT 1 CHECK (dirty IN (0, 1)),
  last_git_stamp TEXT,
  last_checked_at TEXT,
  last_indexed_at TEXT,
  created_at     TEXT NOT NULL,
  last_seen_at   TEXT NOT NULL,
  deleted_at     TEXT,
  CHECK (
    (kind = 'baseline' AND admin_name IS NULL AND session_id IS NULL AND state = 'active')
    OR (kind = 'session-worktree' AND admin_name IS NOT NULL)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_workspaces_admin
  ON workspaces(project_id, admin_name) WHERE admin_name IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_workspaces_session
  ON workspaces(project_id, session_id) WHERE session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_workspaces_state ON workspaces(state, deleted_at);

CREATE TABLE IF NOT EXISTS index_snapshots (
  snapshot_id            TEXT PRIMARY KEY CHECK (length(snapshot_id) > 0),
  workspace_id           TEXT NOT NULL REFERENCES workspaces(workspace_id)
                           ON UPDATE CASCADE ON DELETE CASCADE,
  project_id             INTEGER NOT NULL CHECK (project_id > 0),
  base_commit            TEXT,
  head_commit            TEXT,
  git_tree_oid           TEXT,
  dirty_tree             INTEGER NOT NULL DEFAULT 0 CHECK (dirty_tree IN (0, 1)),
  manifest_hash          TEXT NOT NULL CHECK (length(manifest_hash) = 64),
  provider_set_hash      TEXT NOT NULL CHECK (length(provider_set_hash) > 0),
  config_hash            TEXT NOT NULL CHECK (length(config_hash) > 0),
  index_version          INTEGER NOT NULL CHECK (index_version >= 1),
  status                 TEXT NOT NULL
                           CHECK (status IN ('building', 'ready', 'partial', 'failed')),
  failure_reason         TEXT,
  degraded_reasons_json  TEXT,
  stats_json             TEXT,
  created_at             TEXT NOT NULL,
  completed_at           TEXT,
  CHECK (status <> 'failed' OR failure_reason IS NOT NULL),
  CHECK (status NOT IN ('ready', 'partial') OR completed_at IS NOT NULL),
  CHECK (status <> 'partial' OR degraded_reasons_json IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_snapshots_one_building
  ON index_snapshots(workspace_id) WHERE status = 'building';
CREATE INDEX IF NOT EXISTS idx_snapshots_ws_created
  ON index_snapshots(workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_snapshots_status_created
  ON index_snapshots(status, created_at);

CREATE TABLE IF NOT EXISTS active_snapshots (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(workspace_id)
                 ON UPDATE CASCADE ON DELETE CASCADE,
  snapshot_id  TEXT NOT NULL REFERENCES index_snapshots(snapshot_id)
                 ON UPDATE CASCADE ON DELETE CASCADE,
  updated_at   TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS trg_active_snapshot_insert
BEFORE INSERT ON active_snapshots BEGIN
  SELECT CASE
    WHEN (SELECT status FROM index_snapshots WHERE snapshot_id = NEW.snapshot_id)
         NOT IN ('ready', 'partial') THEN RAISE(ABORT, 'active snapshot must be ready or partial')
    WHEN (SELECT workspace_id FROM index_snapshots WHERE snapshot_id = NEW.snapshot_id)
         IS NOT NEW.workspace_id THEN RAISE(ABORT, 'active snapshot must belong to workspace')
  END;
END;
CREATE TRIGGER IF NOT EXISTS trg_active_snapshot_update
BEFORE UPDATE OF workspace_id, snapshot_id ON active_snapshots BEGIN
  SELECT CASE
    WHEN (SELECT status FROM index_snapshots WHERE snapshot_id = NEW.snapshot_id)
         NOT IN ('ready', 'partial') THEN RAISE(ABORT, 'active snapshot must be ready or partial')
    WHEN (SELECT workspace_id FROM index_snapshots WHERE snapshot_id = NEW.snapshot_id)
         IS NOT NEW.workspace_id THEN RAISE(ABORT, 'active snapshot must belong to workspace')
  END;
END;

CREATE TABLE IF NOT EXISTS snapshot_files (
  snapshot_id       TEXT NOT NULL REFERENCES index_snapshots(snapshot_id)
                      ON UPDATE CASCADE ON DELETE CASCADE,
  file_path         TEXT NOT NULL CHECK (
                      length(file_path) > 0 AND file_path NOT LIKE '/%' AND instr(file_path, char(92)) = 0
                    ),
  blob_hash         TEXT NOT NULL CHECK (length(blob_hash) = 64),
  language          TEXT,
  file_status       TEXT NOT NULL CHECK (file_status IN (
                      'present', 'deleted', 'unreadable', 'error',
                      'skipped-large', 'skipped-binary', 'skipped-sensitive'
                    )),
  size_bytes        INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  line_count        INTEGER CHECK (line_count IS NULL OR line_count >= 0),
  metrics_json      TEXT,
  PRIMARY KEY (snapshot_id, file_path)
);
CREATE INDEX IF NOT EXISTS idx_snapshot_files_hash ON snapshot_files(blob_hash);

CREATE TABLE IF NOT EXISTS symbols (
  snapshot_id        TEXT NOT NULL REFERENCES index_snapshots(snapshot_id)
                       ON UPDATE CASCADE ON DELETE CASCADE,
  stable_symbol_key  TEXT NOT NULL CHECK (length(stable_symbol_key) > 0),
  provider_symbol_id TEXT,
  file_path          TEXT NOT NULL CHECK (length(file_path) > 0),
  name               TEXT NOT NULL,
  qualified_name     TEXT,
  kind               TEXT NOT NULL CHECK (kind IN (
                       'module', 'namespace', 'class', 'interface', 'type', 'enum',
                       'function', 'method', 'variable', 'property', 'unknown'
                     )),
  signature          TEXT,
  start_line         INTEGER NOT NULL CHECK (start_line >= 1),
  start_column       INTEGER NOT NULL CHECK (start_column >= 0),
  end_line           INTEGER NOT NULL CHECK (end_line >= 1),
  end_column         INTEGER NOT NULL CHECK (end_column >= 0),
  analysis_level     TEXT NOT NULL CHECK (analysis_level IN (
                       'syntax', 'static-semantic', 'build-aware', 'runtime-evidence'
                     )),
  resolution_status  TEXT NOT NULL CHECK (resolution_status IN (
                       'resolved', 'partially-resolved', 'unresolved', 'ambiguous'
                     )),
  identity_quality   TEXT NOT NULL DEFAULT 'syntax-location-v1' CHECK (identity_quality IN (
                       'syntax-location-v1', 'compiler-symbol', 'lsp-symbol', 'scip-symbol'
                     )),
  PRIMARY KEY (snapshot_id, stable_symbol_key)
);
CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(snapshot_id, name);
CREATE INDEX IF NOT EXISTS idx_symbols_file ON symbols(snapshot_id, file_path, start_line);
CREATE INDEX IF NOT EXISTS idx_symbols_qualified ON symbols(snapshot_id, qualified_name);

CREATE TABLE IF NOT EXISTS edges (
  snapshot_id       TEXT NOT NULL REFERENCES index_snapshots(snapshot_id)
                      ON UPDATE CASCADE ON DELETE CASCADE,
  edge_key          TEXT NOT NULL CHECK (length(edge_key) > 0),
  from_symbol_key   TEXT NOT NULL,
  to_symbol_key     TEXT,
  to_ref            TEXT,
  relation          TEXT NOT NULL CHECK (relation IN (
                      'imports', 'exports', 'calls', 'references', 'instantiates', 'extends', 'implements',
                      'injects', 'registers', 'reflects', 'loads-dynamically',
                      'subscribes', 'publishes', 'generates', 'tests'
                    )),
  origin            TEXT NOT NULL CHECK (origin IN (
                      'ast', 'lsp', 'scip', 'compiler', 'build',
                      'runtime', 'configuration', 'documentation', 'human', 'inferred'
                    )),
  confidence        REAL NOT NULL CHECK (confidence >= 0.0 AND confidence <= 1.0),
  resolution_status TEXT NOT NULL CHECK (resolution_status IN (
                      'resolved', 'partially-resolved', 'unresolved', 'ambiguous'
                    )),
  type_only         INTEGER NOT NULL DEFAULT 0 CHECK (type_only IN (0, 1)),
  re_export         INTEGER NOT NULL DEFAULT 0 CHECK (re_export IN (0, 1)),
  evidence_id       TEXT,
  metadata_json     TEXT,
  PRIMARY KEY (snapshot_id, edge_key)
);
CREATE INDEX IF NOT EXISTS idx_edges_from ON edges(snapshot_id, from_symbol_key, relation);
CREATE INDEX IF NOT EXISTS idx_edges_to ON edges(snapshot_id, to_symbol_key, relation);
CREATE INDEX IF NOT EXISTS idx_edges_unresolved
  ON edges(snapshot_id, resolution_status) WHERE resolution_status <> 'resolved';

CREATE TABLE IF NOT EXISTS evidence (
  snapshot_id       TEXT NOT NULL REFERENCES index_snapshots(snapshot_id)
                      ON UPDATE CASCADE ON DELETE CASCADE,
  evidence_id       TEXT NOT NULL CHECK (length(evidence_id) > 0),
  subject_ref       TEXT NOT NULL,
  predicate         TEXT NOT NULL,
  object_ref        TEXT,
  source            TEXT NOT NULL CHECK (source IN (
                      'ast', 'lsp', 'scip', 'compiler', 'build',
                      'runtime', 'configuration', 'documentation', 'human', 'inferred'
                    )),
  analysis_level    TEXT CHECK (analysis_level IS NULL OR analysis_level IN (
                      'syntax', 'static-semantic', 'build-aware', 'runtime-evidence'
                    )),
  provider_id       TEXT,
  provider_version  TEXT,
  confidence        REAL NOT NULL CHECK (confidence >= 0.0 AND confidence <= 1.0),
  resolution_status TEXT NOT NULL CHECK (resolution_status IN (
                      'resolved', 'partially-resolved', 'unresolved', 'ambiguous'
                    )),
  evidence_location TEXT,
  details_json      TEXT,
  created_at        TEXT NOT NULL,
  PRIMARY KEY (snapshot_id, evidence_id)
);
CREATE INDEX IF NOT EXISTS idx_evidence_snapshot_subject ON evidence(snapshot_id, subject_ref);
CREATE INDEX IF NOT EXISTS idx_evidence_snapshot_predicate ON evidence(snapshot_id, predicate);

CREATE TABLE IF NOT EXISTS analysis_cache (
  cache_key        TEXT PRIMARY KEY CHECK (length(cache_key) = 64),
  content_hash     TEXT NOT NULL CHECK (length(content_hash) = 64),
  provider_id      TEXT NOT NULL,
  provider_version TEXT NOT NULL,
  config_hash      TEXT NOT NULL,
  language         TEXT NOT NULL,
  payload_json     TEXT NOT NULL,
  payload_bytes    INTEGER NOT NULL CHECK (payload_bytes >= 0),
  created_at       TEXT NOT NULL,
  last_used_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_analysis_cache_lru ON analysis_cache(last_used_at);
`;

export const ARCHITECTURE_SCHEMA_SQL_V2 = `
CREATE TABLE IF NOT EXISTS semantic_review_jobs (
  job_id         TEXT PRIMARY KEY CHECK (length(job_id) > 0),
  project_id     INTEGER NOT NULL CHECK (project_id > 0),
  workspace_id   TEXT,
  snapshot_id    TEXT,
  status         TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed','cancelled')),
  targets_json   TEXT NOT NULL,
  cache_key      TEXT NOT NULL CHECK (length(cache_key) = 64),
  model          TEXT,
  prompt_version TEXT NOT NULL,
  actor_json     TEXT,
  input_chars    INTEGER NOT NULL DEFAULT 0,
  file_count     INTEGER NOT NULL DEFAULT 0,
  budget_json    TEXT,
  force_refresh  INTEGER NOT NULL DEFAULT 0 CHECK (force_refresh IN (0, 1)),
  source_snippets_sent INTEGER NOT NULL DEFAULT 0 CHECK (source_snippets_sent IN (0, 1)),
  cache_hit      INTEGER NOT NULL DEFAULT 0 CHECK (cache_hit IN (0, 1)),
  prefilter_json TEXT,
  proposal_ids_json TEXT,
  usage_json     TEXT,
  error          TEXT,
  created_at     TEXT NOT NULL,
  started_at     TEXT,
  finished_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_semantic_jobs_project_created
  ON semantic_review_jobs(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_semantic_jobs_status ON semantic_review_jobs(status);
`;

export const ARCHITECTURE_SCHEMA_SQL_V3 = `
CREATE TABLE IF NOT EXISTS workspace_changes (
  snapshot_id          TEXT NOT NULL REFERENCES index_snapshots(snapshot_id)
                         ON UPDATE CASCADE ON DELETE CASCADE,
  workspace_id         TEXT NOT NULL REFERENCES workspaces(workspace_id)
                         ON UPDATE CASCADE ON DELETE CASCADE,
  baseline_snapshot_id TEXT,
  file_path            TEXT NOT NULL CHECK (length(file_path) > 0),
  change_kind          TEXT NOT NULL CHECK (change_kind IN ('added','modified','deleted','renamed')),
  old_path             TEXT,
  old_blob_hash        TEXT,
  new_blob_hash        TEXT,
  PRIMARY KEY (snapshot_id, file_path)
);
CREATE INDEX IF NOT EXISTS idx_workspace_changes_ws
  ON workspace_changes(workspace_id, snapshot_id);
`;

export const ARCHITECTURE_SCHEMA_SQL_V4 = `
CREATE TABLE IF NOT EXISTS audit_checks (
  check_id            TEXT PRIMARY KEY CHECK (length(check_id) > 0),
  project_id          INTEGER NOT NULL CHECK (project_id > 0),
  workspace_id        TEXT NOT NULL CHECK (length(workspace_id) > 0),
  snapshot_id         TEXT,
  trigger             TEXT NOT NULL CHECK (trigger IN ('hook','cli','api','mcp','other')),
  scope_kind          TEXT NOT NULL CHECK (scope_kind IN ('full','changed','rules','scoped')),
  evaluated_rules     INTEGER NOT NULL DEFAULT 0 CHECK (evaluated_rules >= 0),
  violation_count     INTEGER NOT NULL DEFAULT 0 CHECK (violation_count >= 0),
  observation_count   INTEGER NOT NULL DEFAULT 0 CHECK (observation_count >= 0),
  insufficient_count  INTEGER NOT NULL DEFAULT 0 CHECK (insufficient_count >= 0),
  suppressed_count    INTEGER NOT NULL DEFAULT 0 CHECK (suppressed_count >= 0),
  blocked             INTEGER NOT NULL DEFAULT 0 CHECK (blocked IN (0,1)),
  at                  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_checks_project_ws_at
  ON audit_checks(project_id, workspace_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_checks_project_trigger
  ON audit_checks(project_id, trigger, blocked);

CREATE TABLE IF NOT EXISTS audit_check_violations (
  check_id    TEXT NOT NULL REFERENCES audit_checks(check_id) ON DELETE CASCADE,
  rule_id     TEXT NOT NULL,
  subject_ref TEXT NOT NULL,
  object_ref  TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (check_id, rule_id, subject_ref, object_ref)
);
`;

export const ARCHITECTURE_SCHEMA_SQL_V5 = `
CREATE TABLE IF NOT EXISTS graph_projections (
  projection_id    TEXT PRIMARY KEY CHECK (length(projection_id) = 64),
  project_id       INTEGER NOT NULL CHECK (project_id > 0),
  workspace_id     TEXT NOT NULL REFERENCES workspaces(workspace_id)
                     ON UPDATE CASCADE ON DELETE CASCADE,
  snapshot_id      TEXT NOT NULL REFERENCES index_snapshots(snapshot_id)
                     ON UPDATE CASCADE ON DELETE CASCADE,
  projection_type  TEXT NOT NULL CHECK (projection_type IN ('module-deps', 'package-deps', 'file-metrics')),
  config_hash      TEXT NOT NULL CHECK (length(config_hash) > 0),
  stats_json       TEXT,
  created_at       TEXT NOT NULL,
  last_accessed_at TEXT NOT NULL,
  UNIQUE (project_id, workspace_id, snapshot_id, projection_type, config_hash)
);
CREATE INDEX IF NOT EXISTS idx_graph_projections_snapshot
  ON graph_projections(project_id, workspace_id, snapshot_id, projection_type);

CREATE TABLE IF NOT EXISTS graph_projection_nodes (
  projection_id      TEXT NOT NULL REFERENCES graph_projections(projection_id)
                       ON UPDATE CASCADE ON DELETE CASCADE,
  node_id            TEXT NOT NULL CHECK (length(node_id) > 0),
  kind               TEXT NOT NULL,
  name               TEXT NOT NULL,
  path               TEXT,
  payload_json       TEXT NOT NULL,
  PRIMARY KEY (projection_id, node_id)
);
CREATE INDEX IF NOT EXISTS idx_graph_projection_nodes_name
  ON graph_projection_nodes(projection_id, name);

CREATE TABLE IF NOT EXISTS graph_projection_edges (
  projection_id     TEXT NOT NULL REFERENCES graph_projections(projection_id)
                      ON UPDATE CASCADE ON DELETE CASCADE,
  edge_id           TEXT NOT NULL CHECK (length(edge_id) > 0),
  from_node_id      TEXT NOT NULL,
  to_node_id        TEXT NOT NULL,
  relation          TEXT NOT NULL,
  count             INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
  resolved          INTEGER NOT NULL DEFAULT 0 CHECK (resolved >= 0),
  unresolved        INTEGER NOT NULL DEFAULT 0 CHECK (unresolved >= 0),
  confidence        REAL NOT NULL DEFAULT 0,
  evidence_refs_json TEXT,
  payload_json      TEXT NOT NULL,
  PRIMARY KEY (projection_id, edge_id)
);
CREATE INDEX IF NOT EXISTS idx_graph_projection_edges_from
  ON graph_projection_edges(projection_id, from_node_id, relation);
CREATE INDEX IF NOT EXISTS idx_graph_projection_edges_to
  ON graph_projection_edges(projection_id, to_node_id, relation);
CREATE INDEX IF NOT EXISTS idx_graph_projection_edges_relation
  ON graph_projection_edges(projection_id, relation);

CREATE TABLE IF NOT EXISTS graph_projection_adjacency (
  projection_id     TEXT NOT NULL REFERENCES graph_projections(projection_id)
                      ON UPDATE CASCADE ON DELETE CASCADE,
  node_id           TEXT NOT NULL,
  direction         TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  neighbor_node_id  TEXT NOT NULL,
  edge_id           TEXT NOT NULL,
  relation          TEXT NOT NULL,
  PRIMARY KEY (projection_id, node_id, direction, edge_id)
);
CREATE INDEX IF NOT EXISTS idx_graph_projection_adjacency_neighbor
  ON graph_projection_adjacency(projection_id, neighbor_node_id, direction);

CREATE TABLE IF NOT EXISTS graph_projection_metrics (
  projection_id  TEXT NOT NULL REFERENCES graph_projections(projection_id)
                   ON UPDATE CASCADE ON DELETE CASCADE,
  metric_key     TEXT NOT NULL CHECK (length(metric_key) > 0),
  payload_json   TEXT NOT NULL,
  PRIMARY KEY (projection_id, metric_key)
);
`;

export const ARCHITECTURE_SCHEMA_SQL_V6 = `
CREATE TABLE IF NOT EXISTS runtime_evidence_proposals (
  proposal_id          TEXT PRIMARY KEY CHECK (length(proposal_id) = 36),
  subject_ref          TEXT NOT NULL CHECK (length(subject_ref) > 0),
  predicate            TEXT NOT NULL CHECK (length(predicate) > 0),
  object_ref           TEXT,
  evidence_location    TEXT,
  confidence           REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  rationale            TEXT NOT NULL DEFAULT '',
  source_session_id    TEXT,
  source_harness       TEXT,
  created_by           TEXT NOT NULL,
  status               TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  created_at           TEXT NOT NULL,
  decided_at           TEXT,
  decided_by           TEXT,
  decision_reason      TEXT,
  approved_evidence_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_runtime_evidence_proposals_status
  ON runtime_evidence_proposals(status, created_at);
`;

export const ARCHITECTURE_SCHEMA_SQL_V7 = `
CREATE TABLE edges_v7 (
  snapshot_id       TEXT NOT NULL REFERENCES index_snapshots(snapshot_id)
                      ON UPDATE CASCADE ON DELETE CASCADE,
  edge_key          TEXT NOT NULL CHECK (length(edge_key) > 0),
  from_symbol_key   TEXT NOT NULL,
  to_symbol_key     TEXT,
  to_ref            TEXT,
  relation          TEXT NOT NULL CHECK (relation IN (
                      'imports', 'exports', 'calls', 'references', 'instantiates', 'extends', 'implements',
                      'injects', 'registers', 'reflects', 'loads-dynamically',
                      'subscribes', 'publishes', 'generates', 'tests'
                    )),
  origin            TEXT NOT NULL CHECK (origin IN (
                      'ast', 'lsp', 'scip', 'compiler', 'build',
                      'runtime', 'configuration', 'documentation', 'human', 'inferred'
                    )),
  confidence        REAL NOT NULL CHECK (confidence >= 0.0 AND confidence <= 1.0),
  resolution_status TEXT NOT NULL CHECK (resolution_status IN (
                      'resolved', 'partially-resolved', 'unresolved', 'ambiguous'
                    )),
  type_only         INTEGER NOT NULL DEFAULT 0 CHECK (type_only IN (0, 1)),
  re_export         INTEGER NOT NULL DEFAULT 0 CHECK (re_export IN (0, 1)),
  evidence_id       TEXT,
  metadata_json     TEXT,
  PRIMARY KEY (snapshot_id, edge_key)
);
INSERT INTO edges_v7
  (snapshot_id, edge_key, from_symbol_key, to_symbol_key, to_ref, relation, origin, confidence,
   resolution_status, type_only, re_export, evidence_id, metadata_json)
SELECT snapshot_id, edge_key, from_symbol_key, to_symbol_key, to_ref, relation, origin, confidence,
       resolution_status, type_only, re_export, evidence_id, metadata_json
FROM edges;
DROP TABLE edges;
ALTER TABLE edges_v7 RENAME TO edges;
CREATE INDEX IF NOT EXISTS idx_edges_from ON edges(snapshot_id, from_symbol_key, relation);
CREATE INDEX IF NOT EXISTS idx_edges_to ON edges(snapshot_id, to_symbol_key, relation);
CREATE INDEX IF NOT EXISTS idx_edges_unresolved
  ON edges(snapshot_id, resolution_status) WHERE resolution_status <> 'resolved';
`;

export const ARCHITECTURE_SCHEMA_SQL_V8 = `
ALTER TABLE symbols ADD COLUMN parent_symbol_key TEXT;
ALTER TABLE symbols ADD COLUMN exported INTEGER CHECK (exported IS NULL OR exported IN (0, 1));
ALTER TABLE symbols ADD COLUMN metadata_json TEXT;
CREATE INDEX IF NOT EXISTS idx_symbols_parent ON symbols(snapshot_id, parent_symbol_key);

ALTER TABLE analysis_cache ADD COLUMN cache_kind TEXT NOT NULL DEFAULT 'syntax';
ALTER TABLE analysis_cache ADD COLUMN payload_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE analysis_cache ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1));
CREATE INDEX IF NOT EXISTS idx_analysis_cache_pin ON analysis_cache(pinned, last_used_at);

CREATE TABLE IF NOT EXISTS symbol_sources (
  snapshot_id         TEXT NOT NULL REFERENCES index_snapshots(snapshot_id)
                        ON UPDATE CASCADE ON DELETE CASCADE,
  symbol_key          TEXT NOT NULL CHECK (length(symbol_key) > 0),
  provider_id         TEXT NOT NULL CHECK (length(provider_id) > 0),
  provider_version    TEXT NOT NULL,
  provider_symbol_id  TEXT,
  origin              TEXT NOT NULL CHECK (origin IN (
                        'ast', 'lsp', 'scip', 'compiler', 'build',
                        'runtime', 'configuration', 'documentation', 'human', 'inferred'
                      )),
  analysis_level      TEXT NOT NULL CHECK (analysis_level IN (
                        'syntax', 'static-semantic', 'build-aware', 'runtime-evidence'
                      )),
  identity_quality    TEXT NOT NULL CHECK (identity_quality IN (
                        'syntax-location-v1', 'compiler-symbol', 'lsp-symbol', 'scip-symbol'
                      )),
  evidence_id         TEXT,
  details_json        TEXT,
  PRIMARY KEY (snapshot_id, symbol_key, provider_id, provider_symbol_id)
);
CREATE INDEX IF NOT EXISTS idx_symbol_sources_symbol ON symbol_sources(snapshot_id, symbol_key);

CREATE TABLE IF NOT EXISTS edge_evidence (
  snapshot_id         TEXT NOT NULL REFERENCES index_snapshots(snapshot_id)
                        ON UPDATE CASCADE ON DELETE CASCADE,
  edge_key            TEXT NOT NULL CHECK (length(edge_key) > 0),
  evidence_id         TEXT NOT NULL CHECK (length(evidence_id) > 0),
  provider_id         TEXT NOT NULL,
  provider_version    TEXT NOT NULL,
  origin              TEXT NOT NULL CHECK (origin IN (
                        'ast', 'lsp', 'scip', 'compiler', 'build',
                        'runtime', 'configuration', 'documentation', 'human', 'inferred'
                      )),
  analysis_level      TEXT NOT NULL CHECK (analysis_level IN (
                        'syntax', 'static-semantic', 'build-aware', 'runtime-evidence'
                      )),
  resolution_status   TEXT NOT NULL CHECK (resolution_status IN (
                        'resolved', 'partially-resolved', 'unresolved', 'ambiguous'
                      )),
  confidence          REAL NOT NULL CHECK (confidence >= 0.0 AND confidence <= 1.0),
  evidence_location   TEXT,
  details_json        TEXT,
  PRIMARY KEY (snapshot_id, edge_key, evidence_id)
);
CREATE INDEX IF NOT EXISTS idx_edge_evidence_edge ON edge_evidence(snapshot_id, edge_key);

CREATE TABLE IF NOT EXISTS unresolved_refs (
  snapshot_id         TEXT NOT NULL REFERENCES index_snapshots(snapshot_id)
                        ON UPDATE CASCADE ON DELETE CASCADE,
  ref_id              TEXT NOT NULL CHECK (length(ref_id) > 0),
  from_symbol_key     TEXT NOT NULL,
  from_file           TEXT NOT NULL,
  language            TEXT,
  relation            TEXT NOT NULL CHECK (relation IN (
                        'imports', 'exports', 'calls', 'references', 'instantiates', 'extends', 'implements',
                        'injects', 'registers', 'reflects', 'loads-dynamically',
                        'subscribes', 'publishes', 'generates', 'tests'
                      )),
  ref_name            TEXT NOT NULL,
  ref_qualifier       TEXT,
  module_specifier    TEXT,
  line                INTEGER NOT NULL CHECK (line >= 1),
  column              INTEGER NOT NULL DEFAULT 0 CHECK (column >= 0),
  candidates_json     TEXT,
  status              TEXT NOT NULL CHECK (status IN ('pending', 'resolved', 'ambiguous', 'external', 'unresolved')),
  provider_id         TEXT,
  evidence_id         TEXT,
  PRIMARY KEY (snapshot_id, ref_id)
);
CREATE INDEX IF NOT EXISTS idx_unresolved_name ON unresolved_refs(snapshot_id, ref_name);
CREATE INDEX IF NOT EXISTS idx_unresolved_module ON unresolved_refs(snapshot_id, module_specifier);
CREATE INDEX IF NOT EXISTS idx_unresolved_file ON unresolved_refs(snapshot_id, from_file);

CREATE TABLE IF NOT EXISTS definition_deltas (
  snapshot_id                  TEXT NOT NULL REFERENCES index_snapshots(snapshot_id)
                                 ON UPDATE CASCADE ON DELETE CASCADE,
  file_path                    TEXT NOT NULL,
  old_blob_hash                TEXT,
  new_blob_hash                TEXT,
  changed_symbol_names_json    TEXT NOT NULL,
  kind                         TEXT NOT NULL CHECK (kind IN ('added', 'modified', 'deleted', 'renamed')),
  PRIMARY KEY (snapshot_id, file_path)
);
`;

export const ARCHITECTURE_SCHEMA_SQL_V9 = `
ALTER TABLE index_snapshots ADD COLUMN storage_snapshot_id TEXT;
CREATE INDEX IF NOT EXISTS idx_snapshots_storage ON index_snapshots(storage_snapshot_id);
`;

export const ARCHITECTURE_SCHEMA_SQL_V10 = `
CREATE VIRTUAL TABLE IF NOT EXISTS symbols_fts USING fts5(
  snapshot_id UNINDEXED,
  stable_symbol_key UNINDEXED,
  file_path UNINDEXED,
  name,
  qualified_name,
  tokenize='trigram'
);
INSERT INTO symbols_fts(rowid, snapshot_id, stable_symbol_key, file_path, name, qualified_name)
SELECT rowid, snapshot_id, stable_symbol_key, file_path, name, qualified_name FROM symbols;
CREATE TRIGGER IF NOT EXISTS trg_symbols_fts_insert AFTER INSERT ON symbols BEGIN
  INSERT INTO symbols_fts(rowid, snapshot_id, stable_symbol_key, file_path, name, qualified_name)
  VALUES (NEW.rowid, NEW.snapshot_id, NEW.stable_symbol_key, NEW.file_path, NEW.name, NEW.qualified_name);
END;
CREATE TRIGGER IF NOT EXISTS trg_symbols_fts_delete AFTER DELETE ON symbols BEGIN
  DELETE FROM symbols_fts WHERE rowid = OLD.rowid;
END;
CREATE TRIGGER IF NOT EXISTS trg_symbols_fts_update
AFTER UPDATE OF snapshot_id, stable_symbol_key, file_path, name, qualified_name ON symbols BEGIN
  DELETE FROM symbols_fts WHERE rowid = OLD.rowid;
  INSERT INTO symbols_fts(rowid, snapshot_id, stable_symbol_key, file_path, name, qualified_name)
  VALUES (NEW.rowid, NEW.snapshot_id, NEW.stable_symbol_key, NEW.file_path, NEW.name, NEW.qualified_name);
END;
`;

export const ARCHITECTURE_SCHEMA_SQL_V11 = `
CREATE TABLE IF NOT EXISTS architecture_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS trg_analysis_cache_bytes_insert AFTER INSERT ON analysis_cache BEGIN
  UPDATE architecture_meta
     SET value = CAST(value AS INTEGER) + NEW.payload_bytes
   WHERE key = 'analysis_cache_bytes';
END;
CREATE TRIGGER IF NOT EXISTS trg_analysis_cache_bytes_delete AFTER DELETE ON analysis_cache BEGIN
  UPDATE architecture_meta
     SET value = CAST(value AS INTEGER) - OLD.payload_bytes
   WHERE key = 'analysis_cache_bytes';
END;
CREATE TRIGGER IF NOT EXISTS trg_analysis_cache_bytes_update AFTER UPDATE OF payload_bytes ON analysis_cache BEGIN
  UPDATE architecture_meta
     SET value = CAST(value AS INTEGER) + NEW.payload_bytes - OLD.payload_bytes
   WHERE key = 'analysis_cache_bytes';
END;
`;

export const ARCHITECTURE_SCHEMA_SQL_V12 = `
DROP INDEX IF EXISTS idx_edges_from;
CREATE INDEX idx_edges_from ON edges(snapshot_id, from_symbol_key, edge_key);
DROP INDEX IF EXISTS idx_edges_to;
CREATE INDEX idx_edges_to ON edges(snapshot_id, to_symbol_key, edge_key);
DROP INDEX IF EXISTS idx_evidence_snapshot_subject;
CREATE INDEX idx_evidence_snapshot_subject ON evidence(snapshot_id, subject_ref, evidence_id);
DROP INDEX IF EXISTS idx_evidence_snapshot_predicate;
CREATE INDEX idx_evidence_snapshot_predicate ON evidence(snapshot_id, predicate, evidence_id);
CREATE INDEX IF NOT EXISTS idx_evidence_snapshot_source ON evidence(snapshot_id, source, evidence_id);
DROP INDEX IF EXISTS idx_symbols_file;
CREATE INDEX idx_symbols_file ON symbols(snapshot_id, file_path, start_line, stable_symbol_key);
`;

export const ARCHITECTURE_SCHEMA_SQL_V13 = `
DROP TABLE IF EXISTS analysis_cache;
DELETE FROM architecture_meta WHERE key = 'analysis_cache_bytes';
DROP TRIGGER IF EXISTS trg_symbols_fts_update;
CREATE TRIGGER trg_symbols_fts_update
AFTER UPDATE OF stable_symbol_key, file_path, name, qualified_name ON symbols BEGIN
  DELETE FROM symbols_fts WHERE rowid = OLD.rowid;
  INSERT INTO symbols_fts(rowid, snapshot_id, stable_symbol_key, file_path, name, qualified_name)
  VALUES (NEW.rowid, NEW.snapshot_id, NEW.stable_symbol_key, NEW.file_path, NEW.name, NEW.qualified_name);
END;
`;

export const ARCHITECTURE_SCHEMA_SQL_V14 = `
DROP TABLE IF EXISTS edge_evidence;
`;

export function applyArchitectureSchema(db: DatabaseSync): void {
  const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
  const version = Number(row?.user_version ?? 0);
  if (version > ARCHITECTURE_SCHEMA_VERSION) {
    throw new Error(`architecture schema version ${version} is newer than supported ${ARCHITECTURE_SCHEMA_VERSION}`);
  }
  if (version === ARCHITECTURE_SCHEMA_VERSION) return;
  if (version < 0 || version > ARCHITECTURE_SCHEMA_VERSION) {
    throw new Error(`unsupported architecture schema version ${version}`);
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    if (version === 0) db.exec(ARCHITECTURE_SCHEMA_SQL);
    if (version < 2) db.exec(ARCHITECTURE_SCHEMA_SQL_V2);
    if (version < 3) db.exec(ARCHITECTURE_SCHEMA_SQL_V3);
    if (version < 4) db.exec(ARCHITECTURE_SCHEMA_SQL_V4);
    if (version < 5) db.exec(ARCHITECTURE_SCHEMA_SQL_V5);
    if (version < 6) db.exec(ARCHITECTURE_SCHEMA_SQL_V6);
    if (version < 7 && version !== 0) db.exec(ARCHITECTURE_SCHEMA_SQL_V7);
    if (version < 8) db.exec(ARCHITECTURE_SCHEMA_SQL_V8);
    if (version < 9) db.exec(ARCHITECTURE_SCHEMA_SQL_V9);
    if (version < 10) db.exec(ARCHITECTURE_SCHEMA_SQL_V10);
    if (version < 11) db.exec(ARCHITECTURE_SCHEMA_SQL_V11);
    if (version < 12) db.exec(ARCHITECTURE_SCHEMA_SQL_V12);
    if (version < 13) db.exec(ARCHITECTURE_SCHEMA_SQL_V13);
    if (version < 14) db.exec(ARCHITECTURE_SCHEMA_SQL_V14);
    db.exec(`PRAGMA user_version = ${ARCHITECTURE_SCHEMA_VERSION}`);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
