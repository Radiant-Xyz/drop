/** Legacy rows in a disposable database, created before the app upgrades CAS. */
export function legacyLaunchFixture(game) {
  return `CREATE SCHEMA drop_cas;
  CREATE TABLE drop_cas.launch_profiles (
    profile_id TEXT PRIMARY KEY, game_id TEXT NOT NULL, name TEXT NOT NULL,
    is_default BOOLEAN NOT NULL DEFAULT FALSE, sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now());
  CREATE TABLE drop_cas.game_launches (
    launch_id TEXT PRIMARY KEY, game_id TEXT NOT NULL, profile_id TEXT,
    name TEXT NOT NULL, command TEXT NOT NULL, platform TEXT NOT NULL,
    umu_id_override TEXT, sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now());
  CREATE TABLE drop_cas.launch_profile_assignments (
    game_id TEXT NOT NULL, ref_kind TEXT NOT NULL, ref_key TEXT NOT NULL,
    profile_id TEXT NOT NULL, PRIMARY KEY (game_id, ref_kind, ref_key));
  INSERT INTO drop_cas.launch_profiles VALUES ('default','${game}','Legacy default',TRUE,0,now());
  INSERT INTO drop_cas.game_launches VALUES ('same-launch','${game}','default','Legacy Play','legacy.exe','Windows',NULL,0,now());
  INSERT INTO drop_cas.launch_profile_assignments VALUES ('${game}','track','release','default');
  CREATE FUNCTION drop_cas.smoke_reject_launch() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF NEW.command = 'smoke-fail-after-delete.exe' THEN
      RAISE EXCEPTION 'Injected launch insert failure';
    END IF;
    RETURN NEW;
  END $$;
  CREATE TRIGGER smoke_reject_launch BEFORE INSERT ON drop_cas.game_launches
    FOR EACH ROW EXECUTE FUNCTION drop_cas.smoke_reject_launch();`;
}
