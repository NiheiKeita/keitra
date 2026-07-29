import { join } from "node:path";
import { homedir } from "node:os";
import { openDatabase, type KeitraDatabase } from "./db/connection.js";
import { loadConfig, writeDefaultConfig, type KeitraConfig } from "./config/configLoader.js";
import { TaskRepository } from "./db/repositories/taskRepository.js";
import { EventRepository } from "./db/repositories/eventRepository.js";

export interface KeitraPaths {
  dataDir: string;
  dbPath: string;
  configPath: string;
  logsDir: string;
}

export function resolvePaths(dataDir: string = join(homedir(), ".keitra")): KeitraPaths {
  return {
    dataDir,
    dbPath: join(dataDir, "keitra.db"),
    configPath: join(dataDir, "config.yaml"),
    logsDir: join(dataDir, "logs"),
  };
}

export class KeitraCore {
  readonly paths: KeitraPaths;
  readonly config: KeitraConfig;
  readonly db: KeitraDatabase;
  readonly tasks: TaskRepository;
  readonly events: EventRepository;

  private constructor(paths: KeitraPaths, config: KeitraConfig, db: KeitraDatabase) {
    this.paths = paths;
    this.config = config;
    this.db = db;
    this.tasks = new TaskRepository(db);
    this.events = new EventRepository(db);
  }

  static init(dataDir?: string): KeitraCore {
    const paths = resolvePaths(dataDir);
    const config = writeDefaultConfig(paths.configPath, paths.dataDir);
    const db = openDatabase(paths.dbPath);
    return new KeitraCore(paths, config, db);
  }

  static open(dataDir?: string): KeitraCore {
    const paths = resolvePaths(dataDir);
    const config = loadConfig(paths.configPath, paths.dataDir);
    const db = openDatabase(paths.dbPath);
    return new KeitraCore(paths, config, db);
  }

  close(): void {
    this.db.close();
  }
}
