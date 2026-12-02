select id, pid, heartbeat_at, started_at
from runs
where state = :pending
