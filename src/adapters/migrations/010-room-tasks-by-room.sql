-- Stage 3 (others-talk-to-your-bot §11.8): a group task someone other than the room owner keeps in their own chat.
-- The group board lists those relations by room, whoever's scope they are in.
-- Rollback: DROP INDEX IF EXISTS aeeis_room_tasks_room_idx;
CREATE INDEX IF NOT EXISTS aeeis_room_tasks_room_idx ON aeeis_room_tasks (tenant_id, room_id, created_at DESC);
