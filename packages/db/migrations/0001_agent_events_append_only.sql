CREATE FUNCTION agent_events_reject_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'agent_events is append-only (% rejected)', TG_OP USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER agent_events_append_only
BEFORE UPDATE OR DELETE ON agent_events
FOR EACH ROW EXECUTE FUNCTION agent_events_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER agent_events_no_truncate
BEFORE TRUNCATE ON agent_events
FOR EACH STATEMENT EXECUTE FUNCTION agent_events_reject_mutation();
