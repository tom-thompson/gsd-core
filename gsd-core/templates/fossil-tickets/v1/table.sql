CREATE TABLE ticket(
  -- Do not change any column that begins with tkt_
  tkt_id INTEGER PRIMARY KEY,
  tkt_uuid TEXT UNIQUE,
  tkt_mtime DATE,
  tkt_ctime DATE,
  -- Add as many fields as required below this line
  type TEXT,
  status TEXT,
  subsystem TEXT,
  priority TEXT,
  severity TEXT,
  foundin TEXT,
  private_contact TEXT,
  resolution TEXT,
  title TEXT,
  comment TEXT,
  -- GSD ticket schema v1 (gsd-core/templates/fossil-tickets/v1)
  assigned_to TEXT,
  opened_by TEXT,
  gsd_scope TEXT,
  gsd_kind TEXT,
  gsd_category TEXT,
  gsd_milestone TEXT,
  gsd_phase TEXT,
  gsd_plan TEXT,
  gsd_parent TEXT,
  gsd_wiki TEXT,
  gsd_branch TEXT,
  gsd_checkin TEXT
);
CREATE TABLE ticketchng(
  -- Do not change any column that begins with tkt_
  tkt_id INTEGER REFERENCES ticket,
  tkt_rid INTEGER REFERENCES blob,
  tkt_mtime DATE,
  tkt_user TEXT,
  -- Add as many fields as required below this line
  login TEXT,
  username TEXT,
  mimetype TEXT,
  icomment TEXT
);
CREATE INDEX ticketchng_idx1 ON ticketchng(tkt_id, tkt_mtime);
