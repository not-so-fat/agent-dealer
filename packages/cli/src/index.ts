import { runDoctor } from "./doctor.js";
import { runSetup, printSetupHelp } from "./setup.js";
import { runStart, printStartHelp } from "./start.js";
import { runStatus } from "./status.js";
import { runStop } from "./stop.js";
import { maybeCheckForUpdateOnRun } from "./update-check.js";
import { getVersion } from "./version.js";
import { runUpgrade, printUpgradeHelp } from "./upgrade.js";
import { runInstall, printInstallHelp } from "./install.js";

function printUsage(): void {
  console.log(`Usage:
  agent-dealer setup [--home DIR] [--force]
  agent-dealer start [--daemon] [--port PORT] [--open] [--force]
  agent-dealer stop
  agent-dealer status
  agent-dealer doctor
  agent-dealer install [--to VERSION] [--migrate-cli] [--purge-global]
  agent-dealer upgrade [--to VERSION] [--yes] [--check]
  agent-dealer agent list
  agent-dealer issue create --title T --repo owner/repo --developer-agent ID --reviewer-agent ID [--description D] [--acceptance-criteria A] [--base-branch B] [--no-enqueue] [--no-auto-merge] [--keep-developer]
  agent-dealer issue import --external-id ID --title T --repo owner/repo --developer-agent ID --reviewer-agent ID [--external-label L] [--keep-developer]
  agent-dealer issue list [--status S1,S2]
  agent-dealer issue show <id> [--include evidence]
  agent-dealer issue start <id>
  agent-dealer issue execute <id>
  agent-dealer issue update <id> [--developer-agent ID] [--reviewer-agent ID]
  agent-dealer issue park <id>
  agent-dealer issue guide <id> --message M
  agent-dealer queue add <issueId>
  agent-dealer queue remove <issueId>
  agent-dealer queue list
  agent-dealer queue move <issueId> --top|--bottom|--before <id>|--after <id>
  agent-dealer action list
  agent-dealer action resolve <id> --choice C --by NAME [--note TEXT]
  agent-dealer land --repo <repo> --pr <n> --head <sha> [--by NAME]
  agent-dealer --version

Human control plane for agent execution.`);
}

export async function runCli(argv: string[]): Promise<number> {
  const args = argv.slice(2);
  const cmd = args[0];

  if (!cmd || cmd === "--help" || cmd === "-h") {
    printUsage();
    return 0;
  }

  if (cmd === "--version" || cmd === "-v") {
    console.log(getVersion());
    return 0;
  }

  if (cmd === "setup") {
    if (args.includes("--help")) {
      printSetupHelp();
      return 0;
    }
    let home: string | undefined;
    let force = false;
    for (let i = 1; i < args.length; i += 1) {
      if (args[i] === "--home") home = args[++i];
      else if (args[i] === "--force") force = true;
      else {
        console.error(`Unknown setup option: ${args[i]}`);
        return 1;
      }
    }
    return runSetup({ home, force });
  }

  if (cmd === "start") {
    if (args.includes("--help")) {
      printStartHelp();
      return 0;
    }
    const { upgraded } = await maybeCheckForUpdateOnRun();
    if (upgraded) return 0;
    let port: number | undefined;
    let open = false;
    let daemon = false;
    let force = false;
    let supervisor = false;
    for (let i = 1; i < args.length; i += 1) {
      const arg = args[i];
      if (arg === "--port") port = Number(args[++i]);
      else if (arg === "--open") open = true;
      else if (arg === "--daemon") daemon = true;
      else if (arg === "--force") force = true;
      else if (arg === "--_supervisor") supervisor = true;
      else {
        if (!supervisor && !args.includes("--_supervisor") && process.env.AGENT_DEALER_SUPERVISOR !== "1") {
          console.log(`Agent Dealer version ${getVersion()}`);
        }
        console.error(`Unknown start option: ${arg}`);
        return 1;
      }
    }
    return runStart({ port, open, daemon, force, supervisor });
  }

  if (cmd === "stop") {
    return runStop();
  }

  if (cmd === "status") {
    return runStatus();
  }

  if (cmd === "doctor") {
    const { upgraded } = await maybeCheckForUpdateOnRun();
    if (upgraded) return 0;
    return runDoctor();
  }

  if (cmd === "install") {
    if (args.includes("--help")) {
      printInstallHelp();
      return 0;
    }
    return runInstall(args.slice(1));
  }

  if (cmd === "upgrade") {
    if (args.includes("--help")) {
      printUpgradeHelp();
      return 0;
    }
    let toVersion: string | undefined;
    let yes = false;
    let check = false;
    for (let i = 1; i < args.length; i += 1) {
      if (args[i] === "--to") toVersion = args[++i];
      else if (args[i] === "--yes") yes = true;
      else if (args[i] === "--check") check = true;
      else {
        console.error(`Unknown upgrade option: ${args[i]}`);
        return 1;
      }
    }
    return runUpgrade({ toVersion, yes, check });
  }

  if (cmd === "agent") {
    const { runAgentCommand } = await import("./agent.js");
    return runAgentCommand(args.slice(1));
  }

  if (cmd === "issue") {
    const { runIssueCommand } = await import("./issue.js");
    return runIssueCommand(args.slice(1));
  }

  if (cmd === "queue") {
    const { runQueueCommand } = await import("./queue.js");
    return runQueueCommand(args.slice(1));
  }

  if (cmd === "action") {
    const { runActionCommand } = await import("./action.js");
    return runActionCommand(args.slice(1));
  }

  if (cmd === "land") {
    const { runLandCommand } = await import("./land.js");
    return runLandCommand(args.slice(1));
  }

  console.error(`Unknown command: ${cmd}`);
  printUsage();
  return 1;
}
