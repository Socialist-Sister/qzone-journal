// Fixed-size pools keep request pressure bounded while sharing slots across posts.
function createTaskPool(limit) {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError("Invalid concurrency");
  const queue = [];
  let active = 0;
  const pump = () => {
    while (active < limit && queue.length) {
      const { task, resolve, reject } = queue.shift();
      active += 1;
      const finish = () => { active -= 1; pump(); };
      Promise.resolve().then(task).then(
        (value) => { resolve(value); finish(); },
        (error) => { reject(error); finish(); },
      );
    }
  };
  return (task) => new Promise((resolve, reject) => {
    queue.push({ task, resolve, reject });
    pump();
  });
}

// Repeated source IDs must inspect the previous write, never race it.
function createKeyedQueue() {
  const pending = new Map();
  return (key, task) => {
    const result = (pending.get(key) || Promise.resolve()).then(task);
    pending.set(key, result);
    const cleanup = () => { if (pending.get(key) === result) pending.delete(key); };
    result.then(cleanup, cleanup);
    return result;
  };
}

async function mapWithConcurrency(items, limit, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;
  let failed = false;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failed && nextIndex < items.length) {
      const index = nextIndex++;
      try { results[index] = await mapper(items[index], index); }
      catch (error) { failed = true; throw error; }
    }
  });
  // Recovery and index flushing must wait for every active write to settle.
  const settled = await Promise.allSettled(workers);
  const rejection = settled.find((result) => result.status === "rejected");
  if (rejection) throw rejection.reason;
  return results;
}

function remainingPageDelay(minimumInterval, processingElapsed) {
  return Math.max(0, minimumInterval - Math.max(0, processingElapsed));
}

module.exports = { createTaskPool, createKeyedQueue, mapWithConcurrency, remainingPageDelay };
