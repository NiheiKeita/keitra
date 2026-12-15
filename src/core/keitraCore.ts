import { join } from "node:path";
import { homedir } from "node:os";
import { createDataVersionReader, openDatabase, type KeitraDatabase } from "./db/connection.js";
import { loadConfig, writeDefaultConfig, type KeitraConfig } from "./config/configLoader.js";
import { TaskRepository } from "./db/repositories/taskRepository.js";
import { EventRepository } from "./db/repositories/eventRepository.js";
import { MessageRepository } from "./db/repositories/messageRepository.js";
import { SessionRepository } from "./db/repositories/sessionRepository.js";
import { RepositoryRepository } from "./db/repositories/repositoryRepository.js";
import { SkillRepository } from "./db/repositories/skillRepository.js";
import { ApprovalRepository } from "./db/repositories/approvalRepository.js";
import { CommandRepository } from "./db/repositories/commandRepository.js";
import { TaskService } from "./tasks/taskService.js";
import { MessageService } from "./tasks/messageService.js";
import { TaskWorktreeCoordinator } from "./git/taskWorktreeCoordinator.js";
import { SkillService } from "./skills/skillService.js";
import { ConcurrencyGate } from "./concurrency/concurrencyGate.js";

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
  readonly skills: SkillRepository;
  readonly approvals: ApprovalRepository;
  readonly commands: CommandRepository;
  readonly taskService: TaskService;
  readonly messageService: MessageService;
  readonly taskWorktrees: TaskWorktreeCoordinator;
  readonly skillService: SkillService;
  readonly concurrencyGate: ConcurrencyGate;
  /** Changes whenever the DB may have changed; see createDataVersionReader. */
  readonly dataVersion: () => string;

  private constructor(
    paths: KeitraPaths,
    config: KeitraConfig,
    db: KeitraDatabase,
    skillsDir?: string,
  ) {
    this.paths = paths;
    this.config = config;
    this.db = db;
    this.dataVersion = createDataVersionReader(db);
    this.tasks = new TaskRepository(db);
    this.events = new EventRepository(db);
    this.messages = new MessageRepository(db);
    this.sessions = new SessionRepository(db);
    this.repositories = new RepositoryRepository(db);
    this.skills = new SkillRepository(db);
    this.approvals = new ApprovalRepository(db);
    this.commands = new CommandRepository(db);
    this.taskService = new TaskService(this.tasks, this.events);
    this.messageService = new MessageService(this.messages, this.events);
    this.skillService = new SkillService(this.skills, this.events);
    this.concurrencyGate = new ConcurrencyGate(this.sessions, config);
    this.taskWorktrees = new TaskWorktreeCoordinator(
      this.taskService,
      this.tasks,
      this.events,
      config,
      undefined,
      this.skillService,
      skillsDir,
    );
  }

  static init(dataDir?: string, skillsDir?: string): KeitraCore {
    const paths = resolvePaths(dataDir);
    const config = writeDefaultConfig(paths.configPath, paths.dataDir);
    const db = openDatabase(paths.dbPath);
    return new KeitraCore(paths, config, db, skillsDir);
  }

  static open(dataDir?: string, skillsDir?: string): KeitraCore {
    const paths = resolvePaths(dataDir);
    const config = loadConfig(paths.configPath, paths.dataDir);
    const db = openDatabase(paths.dbPath);
    return new KeitraCore(paths, config, db, skillsDir);
  }

  close(): void {
    this.db.close();
  }
}
