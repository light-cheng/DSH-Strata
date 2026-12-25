// Pids chosen by the test. How a shorter pid written over a longer one reads
// ("812" over "6540\n" is "8120\n") depends on their lengths, and the real ones
// have any length.

/** Run `fn` (not async) as process `self`, on a computer where only `self` and `running` run. */
export function asPid(self, running, fn) {
  const own = Object.getOwnPropertyDescriptor(process, "pid");
  const kill = process.kill;
  Object.defineProperty(process, "pid", { ...own, value: self });
  process.kill = (pid, signal) => {
    if (signal !== 0) throw new Error("only asked whether it runs");
    if (pid === self || running.includes(pid)) return true;
    throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
  };
  try {
    return fn();
  } finally {
    process.kill = kill;
    Object.defineProperty(process, "pid", own);
  }
}
