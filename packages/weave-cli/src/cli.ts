import { CommandParser } from './parser.js';
import { initCommand } from './commands/init.js';
import { statusCommand } from './commands/status.js';
import { daemonCommand } from './commands/daemon.js';
import { dashboardCommand } from './commands/dashboard.js';
import { scanCommand } from './commands/scan.js';
import { chpassCommand } from './commands/chpass.js';
import { doctorCommand } from './commands/doctor.js';
import { uninstallCommand } from './commands/uninstall.js';
import { attachCommand } from './commands/attach.js';
import { envCommand } from './commands/env.js';
import { archCommand } from './commands/architecture/index.js';
import type { Command, CommandContext } from './parser.js';
import { initCliLocale, t } from './i18n/index.js';
import type { MessageKey } from './i18n/dict/index.js';
import { WEAVE_VERSION } from '@weavecode/server';

// node:sqlite 的实验期警告在 CLI 每条命令上都刷一遍（加载链经 @weavecode/server
// → db/db.js），对用户零信息量——我们自己在 24.x 上跑得很稳。只吞 SQLite 这一条
// （按措辞认，别的 ExperimentalWarning 照发），在模块加载最早期装上。
const origEmitWarning = process.emitWarning.bind(process);
process.emitWarning = (warning, ...args: unknown[]) => {
  const text = typeof warning === 'string' ? warning : String(warning);
  if (text.includes('SQLite is an experimental feature')) return;
  return (origEmitWarning as (...a: unknown[]) => void)(warning, ...args);
};

// CLI 与 server 同版本发布（monorepo 同步 bump）——版本号单一出口在
// @weavecode/server 的 WEAVE_VERSION（从其 package.json 派生）。
const readVersion = (): string => WEAVE_VERSION;

/** Render one command (with its subcommands, indented) as help lines. */
function printCommandEntry(cmd: Command): void {
  if (!cmd.description) return;
  console.log(`  ${cmd.name.padEnd(12)}${t(cmd.description as MessageKey)}`);
  for (const sub of cmd.subcommands ?? []) {
    const names = [sub.name, ...(sub.aliases ?? [])].join(', ');
    const desc = sub.description ? t(sub.description as MessageKey) : '';
    console.log(`    ${names.padEnd(12)}${desc}`);
  }
}

/** Help renders command/option `description` fields as dict keys. */
function showHelp(parser: CommandParser): void {
  const version = readVersion();
  console.log(`${t('help.tagline', { version })}\n`);
  console.log(`${t('help.usage')}\n`);
  console.log(t('help.commands'));
  for (const cmd of parser.getAllCommands()) {
    printCommandEntry(cmd);
  }
  console.log(`\n${t('help.globalOptions')}`);
  for (const opt of parser.getGlobalOptions()) {
    const flag = opt.short ? `-${opt.short}, --${opt.name}` : `    --${opt.name}`;
    console.log(`  ${flag.padEnd(20)}${t(opt.description as MessageKey)}`);
  }
}

/** 父命令缺/错子命令时的可用子命令清单（stderr，紧随错误行）。 */
function showSubcommandHelp(cmd: Command): void {
  console.error(t('help.subcommands'));
  for (const sub of cmd.subcommands ?? []) {
    const names = [sub.name, ...(sub.aliases ?? [])].join(', ');
    const desc = sub.description ? t(sub.description as MessageKey) : '';
    console.error(`  ${names.padEnd(12)}${desc}`);
  }
}

export class CLI {
  private parser: CommandParser;

  constructor() {
    this.parser = new CommandParser();
    this.registerCommands();
  }

  private registerCommands(): void {
    this.parser.registerCommand(initCommand);
    this.parser.registerCommand(uninstallCommand);
    this.parser.registerCommand(statusCommand);
    this.parser.registerCommand(daemonCommand);
    this.parser.registerCommand(dashboardCommand);
    this.parser.registerCommand(scanCommand);
    this.parser.registerCommand(chpassCommand);
    this.parser.registerCommand(doctorCommand);
    this.parser.registerCommand(attachCommand);
    this.parser.registerCommand(envCommand);
    this.parser.registerCommand(archCommand);
  }

  async run(argv: string[] = process.argv.slice(2)): Promise<void> {
    // CLI 可能启于 Claude Code 会话内：剥离 child-session 标记，防止传染给
    // ensureDaemonRunning 拉起的 daemon（进而污染其派生的终端/子会话）。
    delete process.env.CLAUDE_CODE_CHILD_SESSION;
    // 语言先于 help/错误解析：settings.json 的 locale（或 WEAVE_LOCALE）决定
    // 本次调用全部输出语言。
    await initCliLocale();
    const result = this.parser.parse(argv);

    // Global flags
    if (result.flags.version) {
      console.log(readVersion());
      return;
    }
    if (result.flags.help || result.command.length === 0) {
      showHelp(this.parser);
      return;
    }

    // Find the resolved command
    let cmd: Command | undefined;
    for (const name of result.command) {
      const next = cmd ? cmd.subcommands?.find(s => s.name === name || s.aliases?.includes(name)) : this.parser.getCommand(name);
      cmd = next ?? cmd;
    }

    if (!cmd?.action) {
      // 父命令（有子命令无 action）裸调用或尾部词不是其子命令——别误报
      // unknown command；parser 把不匹配的尾部词留在 positionals 里。
      if (cmd?.subcommands?.length) {
        const attempted = result.positional[0];
        if (attempted) {
          console.error(t('cli.unknownSubcommand', { command: cmd.name, subcommand: attempted }));
        } else {
          console.error(t('cli.missingSubcommand', { command: cmd.name }));
        }
        showSubcommandHelp(cmd);
        process.exit(1);
      }
      console.error(t('cli.unknownCommand', { command: result.command.join(' ') }));
      showHelp(this.parser);
      process.exit(1);
    }

    // 叶子命令拒绝多余位置参数——此前 `weave dashboard stop` 里的 stop 被
    // 静默忽略、照常打开了控制台。
    const maxPositionals = cmd.maxPositionals ?? 0;
    if (result.positional.length > maxPositionals) {
      const path = result.command.join(' ');
      console.error(
        t('cli.unexpectedPositional', { command: path, arg: result.positional[maxPositionals] }),
      );
      showHelp(this.parser);
      process.exit(1);
    }

    const errors = this.parser.validateFlags(result.flags, cmd);
    if (errors.length > 0) {
      for (const e of errors) console.error(t('cli.error', { error: e }));
      process.exit(1);
    }

    const context: CommandContext = {
      commandPath: result.command,
      flags: result.flags,
      positional: result.positional,
      raw: result.raw,
    };

    await cmd.action(context);
  }
}
