update calls
set state = :failed, cost_usd = null, cost_known = 0
where run_id = :run_id and state = :pending
