with input as (select :run_id::text as run_id)
update runs
set
  cost_usd = coalesce((select sum(cost_usd) from calls, input where calls.run_id = input.run_id and cost_known = 1), 0),
  unknown_cost_calls = (select count(*) from calls, input where calls.run_id = input.run_id and cost_known = 0)
where id = (select run_id from input)
