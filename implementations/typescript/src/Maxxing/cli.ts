const usage = 'Usage: maxxing-typescript --help | --version | selfcheck | run-queue BARE_REPO STATE MANIFEST | status BARE_REPO';

async function status(repository: string): Promise<number> {
  const { pinGit } = await import('./native_git.ts');
  let pin: Awaited<ReturnType<typeof pinGit>>;
  try {
    pin = await pinGit(repository);
  } catch {
    console.error('Status unavailable: invalid or unavailable bare repository');
    return 1;
  }
  console.log(`main ${pin.commit}`);
  return 0;
}

export function dispatch(args: readonly string[]): number | Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === 'help')) {
    console.log(usage);
    return 0;
  }
  if (args.length === 1 && args[0] === '--version') {
    console.log('maxxing-typescript 0.1.0');
    return 0;
  }
  if (args.length === 2 && args[0] === 'status') {
    return status(args[1]);
  }
  console.error(usage);
  return 2;
}
