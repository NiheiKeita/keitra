import { join } from "node:path";
import { homedir } from "node:os";
import { openDatabase, type KeitraDatabase } from "./db/connection.js";
import { loadConfig, writeDefaultConfig, type KeitraConfig } from "./config/configLoader.js";
import { TaskRepository } from "./db/repositories/taskRepository.js";
import { EventRepository } from "./db/repositories/eventRepository.js";
import { MessageRepository } from "./db/repositories/messageRepository.js";
import { SessionRepository } from "./db/repositories/sessionRepository.js";
import { RepositoryRepository } from "./db/repositories/repositoryRepository.js";
import { TaskService } from "./tasks/taskService.js";
import { MessageService } from "./tasks/messageService.js";
import { TaskWorktreeCoordinator } from "./git/taskWorktreeCoordinator.js";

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
  readonly messages: MessageRepository;
  readonly sessions: SessionRepository;
  readonly repositories: RepositoryRepository;
  readonly taskService: TaskService;
  readonly messageService: MessageService;
  readonly taskWorktrees: TaskWorktreeCoordinator;

  private constructor(paths: KeitraPaths, config: KeitraConfig, db: KeitraDatabase) {
    this.paths = paths;
    this.config = config;
    this.db = db;
    this.tasks = new TaskRepository(db);
    this.events = new EventRepository(db);
    this.messages = new MessageRepository(db);
    this.sessions = new SessionRepository(db);
    this.repositories = new RepositoryRepository(db);
    this.taskService = new TaskService(this.tasks, this.events);
    this.messageService = new MessageService(this.messages, this.events);
    this.taskWorktrees = new TaskWorktreeCoordinator(
      this.taskService,
      this.tasks,
      this.events,
      config,
    );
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
