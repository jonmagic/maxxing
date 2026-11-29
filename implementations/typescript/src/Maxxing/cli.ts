const usage = 'Usage: maxxing-typescript --help | --version | selfcheck | run-queue BARE_REPO STATE MANIFEST';

export function dispatch(args: readonly string[]): number {
  if (args.length === 1 && (args[0] === '--help' || args[0] === 'help')) {
    console.log(usage);
    return 0;
  }
  console.error(usage);
  return 2;
}
