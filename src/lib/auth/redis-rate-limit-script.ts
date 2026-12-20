// The three keys share a Redis Cluster hash tag. Use Redis time for all
// instances, and preserve the memory store's one-second bucket boundaries.
export const rateLimitScript = `
local req, tok, leases = KEYS[1], KEYS[2], KEYS[3]
local op, owner = ARGV[1], ARGV[2]
local clock = redis.call('TIME')
local second = tonumber(clock[1])
local now = second * 1000 + math.floor(tonumber(clock[2]) / 1000)
local ttl = tonumber(ARGV[3])

if op == 'renew' then
  local expires = redis.call('ZSCORE', leases, owner)
  if not expires or tonumber(expires) <= now then return 0 end
  redis.call('ZADD', leases, now + ttl, owner)
  redis.call('PEXPIRE', leases, ttl)
  return 1
end
if op == 'release' then
  if redis.call('ZREM', leases, owner) == 1 and ARGV[4] ~= '' then
    local n = redis.call('HGET', req, ARGV[4])
    if n and tonumber(n) > 0 then redis.call('HINCRBY', req, ARGV[4], -1) end
  end
  return 1
end

-- Sparse per-second buckets, trimmed even on a long-running stream.
local function window(key, limit)
  local rows, active = redis.call('HGETALL', key), {}
  local total, first = 0, 0
  for i = 1, #rows, 2 do
    local sec, count = tonumber(rows[i]), tonumber(rows[i+1])
    if sec <= second - 60 or count == 0 then
      redis.call('HDEL', key, rows[i])
    elseif sec <= second then
      total = total + count
      active[sec] = count
      if first == 0 or sec < first then first = sec end
    end
  end
  local reset = first > 0 and (first + 60) * 1000 or 0
  -- After an over-limit token settlement, several buckets may need to age out.
  local retry = reset
  if limit > 0 and total >= limit then
    local remaining = total
    for sec = second - 59, second do
      remaining = remaining - (active[sec] or 0)
      if remaining < limit then retry = (sec + 60) * 1000; break end
    end
  end
  return total, reset, retry
end
if op == 'settle' then
  window(tok, 0)
  redis.call('HINCRBY', tok, second, ARGV[4])
  redis.call('EXPIRE', tok, 61)
  return 1
end

redis.call('ZREMRANGEBYSCORE', leases, '-inf', now)
local active = redis.call('ZCARD', leases)
local rpm, tpm, max = tonumber(ARGV[4]), tonumber(ARGV[5]), tonumber(ARGV[6])
local requests, rReset, rRetry = window(req, rpm)
local tokens, tReset, tRetry = window(tok, tpm)
local verdict, retry = 'ok', 0
if op == 'admit' then
  if max > 0 and active >= max then verdict, retry = 'concurrency', now+1000
  elseif rpm > 0 and requests >= rpm then verdict, retry, rReset = 'rpm', rRetry, rRetry
  elseif tpm > 0 and tokens >= tpm then verdict, retry, tReset = 'tpm', tRetry, tRetry
  else
    redis.call('HINCRBY', req, second, 1)
    redis.call('EXPIRE', req, 61)
    redis.call('ZADD', leases, now+ttl, owner)
    redis.call('PEXPIRE', leases, ttl)
    requests, active = requests+1, active+1
    if rReset == 0 then rReset = (second+60)*1000 end
  end
end
return {verdict, now, requests, tokens, active, rReset, tReset, retry}
`
