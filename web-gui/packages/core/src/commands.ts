import type { CommandDef } from '@kicad-web-gui/protocol';

export class CommandRegistry {
  private readonly commands = new Map<string, CommandDef>();
  private readonly listeners = new Set<() => void>();

  register(command: CommandDef): () => void {
    this.commands.set(command.id, command);
    this.notify();
    return () => {
      if (this.commands.get(command.id) === command) {
        this.commands.delete(command.id);
        this.notify();
      }
    };
  }

  registerMany(commands: CommandDef[]): () => void {
    for (const command of commands) {
      this.commands.set(command.id, command);
    }
    this.notify();
    return () => {
      let changed = false;
      for (const command of commands) {
        if (this.commands.get(command.id) === command) {
          this.commands.delete(command.id);
          changed = true;
        }
      }
      if (changed) {
        this.notify();
      }
    };
  }

  unregister(id: string): void {
    if (this.commands.delete(id)) {
      this.notify();
    }
  }

  get(id: string): CommandDef | undefined {
    return this.commands.get(id);
  }

  list(): CommandDef[] {
    return [...this.commands.values()];
  }

  listEnabled(): CommandDef[] {
    return this.list().filter((cmd) => (cmd.isEnabled ? cmd.isEnabled() : true));
  }

  canRun(id: string): boolean {
    const cmd = this.commands.get(id);
    if (!cmd) {
      return false;
    }
    return cmd.isEnabled ? cmd.isEnabled() : true;
  }

  isChecked(id: string): boolean {
    const cmd = this.commands.get(id);
    if (!cmd || !cmd.isChecked) {
      return false;
    }
    return cmd.isChecked();
  }

  async execute(id: string): Promise<boolean> {
    const cmd = this.commands.get(id);
    if (!cmd) {
      return false;
    }
    if (cmd.isEnabled && !cmd.isEnabled()) {
      return false;
    }
    await cmd.run();
    return true;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  clear(): void {
    if (this.commands.size > 0) {
      this.commands.clear();
      this.notify();
    }
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      listener();
    }
  }
}

export const defaultCommandRegistry = new CommandRegistry();
