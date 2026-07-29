import type { KeitraDatabase } from "../connection.js";

export interface RecordedCommand {
  id: number;
  taskId: string;
  command: string;
  exitCode: number | null;
}

export class CommandRepository {
  constructor(private readonly db: KeitraDatabase) {}

  record(taskId: string, command: string, exitCode: number): RecordedCommand {
    const result = this.db
      .prepare(
        `INSERT INTO commands (task_id, command, exit_code, ended_at)
         VALUES (@taskId, @command, @exitCode, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
      )
      .run({ taskId, command, exitCode });
    return { id: Number(result.lastInsertRowid), taskId, command, exitCode };
  }

  recordTestResult(taskId: string, commandId: number, passed: boolean, summary: string): void {
    this.db
      .prepare(
        `INSERT INTO test_results (task_id, command_id, passed, summary)
         VALUES (@taskId, @commandId, @passed, @summary)`,
      )
      .run({ taskId, commandId, passed: passed ? 1 : 0, summary });
  }
}
