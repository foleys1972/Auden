-- BT IPTrade SIPREC (turrets and TPO) and planned maintenance without call loss.

-- Draining a logger can move its calls in progress to other loggers in its group (routers do it, make-before-break)
-- instead of waiting for them to end: trading lines stay up all day, so a plain drain may never finish.
ALTER TABLE recorders ADD COLUMN drain_move BOOLEAN NOT NULL DEFAULT false;

-- Text search also covers the BT turret fields: the logged-in user, the turret, the turret's call ids and the
-- participants' logins (call_meta bt_* fields, see services/call-meta.js).
CREATE OR REPLACE FUNCTION refresh_recording_search(rec_id BIGINT) RETURNS void LANGUAGE sql AS $$
  UPDATE recordings r SET search_tsv =
      setweight(to_tsvector('simple', concat_ws(' ', r.local_party, r.remote_party, r.counterparty, r.subject,
                                               r.call_ref, r.sip_call_id, r.call_meta->>'source_caller_id', r.call_meta->>'destination_caller_id',
                                               r.call_meta->>'bt_user_id', r.call_meta->>'bt_turret_id', r.call_meta->>'bt_call_ids',
                                               r.call_meta->>'bt_logins', r.call_meta->>'bt_slots',
                                               t.display_name, t.login, l.name,
        (SELECT string_agg(concat_ws(' ', p.value, p.display_name), ' ') FROM recording_participants p WHERE p.recording_id = r.id))), 'A')
   || setweight(to_tsvector('english', concat_ws(' ', r.subject, r.notes)), 'B')
   || setweight(to_tsvector('english', coalesce(
        (SELECT string_agg(s.text, ' ' ORDER BY s.start_ms) FROM transcript_segments s WHERE s.recording_id = r.id), '')), 'C')
   || setweight(to_tsvector('english', coalesce(
        (SELECT string_agg(m.body, ' ' ORDER BY m.sent_at, m.id) FROM chat_messages m WHERE m.recording_id = r.id), '')), 'C')
  FROM recordings r2
  LEFT JOIN traders t ON t.id = r2.trader_id
  LEFT JOIN lines l ON l.id = r2.line_id
  WHERE r.id = rec_id AND r2.id = rec_id;
$$;

-- only recordings that already carry BT fields need their search text rebuilt (none before this release)
SELECT refresh_recording_search(id) FROM recordings WHERE call_meta ? 'bt_user_id';
