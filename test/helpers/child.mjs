// Messages of a forked process, one by one: `next()` gives the next, sent
// already or not, and fails when the process ends or says nothing for `ms`.
export function replies(child, ms = 20_000) {
  const waiting = [];
  const sent = [];
  let ended = null;
  const end = (why) => {
    ended ??= new Error(`the process has ended (${why})`);
    for (const { fail } of waiting.splice(0)) fail(ended);
  };
  child.on("message", (message) => (waiting.length ? waiting.shift().take(message) : sent.push(message)));
  child.once("error", (error) => end(error.message));
  child.once("exit", (code, signal) => end(signal ?? code));
  return () => new Promise((resolve, reject) => {
    if (sent.length) return resolve(sent.shift());
    if (ended) return reject(ended);
    const one = { take: (message) => (clearTimeout(timer), resolve(message)), fail: (error) => (clearTimeout(timer), reject(error)) };
    const timer = setTimeout(() => {
      waiting.splice(waiting.indexOf(one), 1);
      reject(new Error(`no message for ${ms} ms`));
    }, ms);
    waiting.push(one);
  });
}
