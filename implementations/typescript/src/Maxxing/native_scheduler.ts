export type TaskState = 'ready' | 'waiting' | 'running' | 'landed' | 'parked';

export type Task = {
  id: string;
  state: TaskState;
  dependsOn: readonly string[];
  rounds: number;
  maxRounds: number;
  waitingReason?: string;
};

export type Snapshot = {
  tasks: readonly Task[];
  slots: number;
  running: number;
  tipHealthy: boolean;
  paused: boolean;
  plannerAllowed: boolean;
};

export type Action =
  | { kind: 'dispatch'; taskId: string }
  | { kind: 'wait'; reason: string; wakeOn: string }
  | { kind: 'plan' }
  | { kind: 'repair' };

export function nextAction(snapshot: Snapshot): Action {
  if (snapshot.paused) return { kind: 'wait', reason: 'paused', wakeOn: 'resume' };
  if (!snapshot.tipHealthy) return { kind: 'repair' };
  if (snapshot.running >= snapshot.slots) {
    return { kind: 'wait', reason: 'no-slot', wakeOn: 'slot-released' };
  }

  const tasksById = new Map(snapshot.tasks.map(task => [task.id, task] as const));
  const ready = snapshot.tasks.find(task =>
    task.state === 'ready' && task.dependsOn.every(id => tasksById.get(id)?.state === 'landed'));
  if (ready) return { kind: 'dispatch', taskId: ready.id };

  if (snapshot.plannerAllowed && !snapshot.tasks.some(task =>
    task.state === 'ready' || task.state === 'running')) {
    const landable = new Set<string>();
    const remaining = new Map<string, number>();
    const dependents = new Map<string, string[]>();
    for (const [id, task] of tasksById) {
      if (task.state === 'landed' || (task.state === 'waiting' && task.dependsOn.length === 0)) {
        landable.add(id);
      } else if (task.state === 'waiting') {
        remaining.set(id, task.dependsOn.length);
        for (const dependency of task.dependsOn) {
          const waiting = dependents.get(dependency);
          if (waiting) waiting.push(id);
          else dependents.set(dependency, [id]);
        }
      }
    }
    // Newly landable tasks extend the set; cycles cannot seed it.
    for (const id of landable) {
      for (const dependent of dependents.get(id) ?? []) {
        const count = (remaining.get(dependent) ?? 0) - 1;
        remaining.set(dependent, count);
        if (count === 0) landable.add(dependent);
      }
    }
    if (!snapshot.tasks.some(task => task.state === 'waiting' && task.dependsOn.some(id =>
      landable.has(id) && tasksById.get(id)?.state !== 'landed'))) {
      return { kind: 'plan' };
    }
  }

  if (snapshot.tasks.some(task => task.state === 'running') || hasKnownProgress(tasksById)) {
    return { kind: 'wait', reason: 'in-flight', wakeOn: 'task-progress' };
  }

  return { kind: 'wait', reason: 'idle', wakeOn: 'new-goal' };
}

// True when an unfinished task can still unblock using only already-known tasks.
function hasKnownProgress(tasksById: ReadonlyMap<string, Task>): boolean {
  const memo = new Map<string, boolean>();
  const resolvable = (id: string, visiting: Set<string>): boolean => {
    const task = tasksById.get(id);
    if (!task) return false;
    if (task.state === 'landed' || task.state === 'running') return true;
    if (task.state === 'parked') return false;
    const known = memo.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) return false;
    visiting.add(id);
    const result = task.dependsOn.every(dep => resolvable(dep, visiting));
    visiting.delete(id);
    memo.set(id, result);
    return result;
  };
  for (const task of tasksById.values()) {
    if ((task.state === 'waiting' || task.state === 'ready') && resolvable(task.id, new Set())) {
      return true;
    }
  }
  return false;
}

export function reconcile(tasks: readonly Task[], landedIds: ReadonlySet<string>): Task[] {
  const next = tasks.map((task): Task => ({
    ...task,
    state: task.state !== 'running' && task.state !== 'parked' && landedIds.has(task.id)
      ? 'landed'
      : task.state,
  }));
  const landed = new Set(next.filter(task => task.state === 'landed').map(task => task.id));
  for (const task of next) {
    if (task.state === 'waiting' && task.dependsOn.every(id => landed.has(id))) {
      task.state = 'ready';
    }
  }
  return next;
}
