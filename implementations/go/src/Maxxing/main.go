package main

import (
	"bytes"
	"fmt"
	"io"
	"os"
)

const (
	version = "maxxing-go 0.1.0\n"
	usage   = "Usage: maxxing-go --help | --version | selfcheck | queue <store> <goal-id> <ambition-id> <contract-hash> | run-queue BARE_TARGET STATE_DIRECTORY QUEUE_JSON\n"
)

func run(args []string, stdout, stderr io.Writer) int {
	if len(args) > 0 && args[0] == "run-queue" {
		return goRunQueueCommand(args, stdout, stderr)
	}
	if len(args) > 0 && args[0] == "queue" {
		return goQueueCommand(args, stdout, stderr)
	}
	if len(args) == 1 {
		switch args[0] {
		case "--version":
			return writeOutput(stdout, stderr, version)
		case "--help":
			return writeOutput(stdout, stderr, usage)
		case "selfcheck":
			return selfcheck(stdout, stderr)
		case "--fixture-go-state-lock":
			if err := goStateLockFixture(); err != nil {
				fmt.Fprintf(stderr, "GoStateLockFixture: %v\n", err)
				return 1
			}
			return writeOutput(stdout, stderr, "PASS GoStateLockFixture\n")
		case "--fixture-go-state-ledger":
			if err := goStateLedgerFixture(); err != nil {
				fmt.Fprintf(stderr, "GoStateLedgerFixture: %v\n", err)
				return 1
			}
			return writeOutput(stdout, stderr, "PASS GoStateLedgerFixture\n")
		case "--fixture-go-state-receipts":
			if err := goStateReceiptsFixture(); err != nil {
				fmt.Fprintf(stderr, "GoStateReceiptsFixture: %v\n", err)
				return 1
			}
			return writeOutput(stdout, stderr, "PASS GoStateReceiptsFixture\n")
		case "--fixture-go-review":
			if err := goReviewFixture(); err != nil {
				fmt.Fprintf(stderr, "GoReviewFixture: %v\n", err)
				return 1
			}
			return writeOutput(stdout, stderr, "PASS GoReviewFixture\n")
		case "--fixture-go-inference":
			if err := goInferenceFixture(); err != nil {
				fmt.Fprintf(stderr, "GoInferenceFixture: %v\n", err)
				return 1
			}
			return writeOutput(stdout, stderr, "PASS GoInferenceFixture\n")
		case "--fixture-go-command":
			if err := goCommandFixture(); err != nil {
				fmt.Fprintf(stderr, "GoCommandFixture: %v\n", err)
				return 1
			}
			return writeOutput(stdout, stderr, "PASS GoCommandFixture\n")
		case "--fixture-go-contracts":
			if err := goContractsFixture(); err != nil {
				fmt.Fprintf(stderr, "GoContractsFixture: %v\n", err)
				return 1
			}
			return writeOutput(stdout, stderr, "PASS GoContractsFixture\n")
		case "--fixture-go-planner":
			if err := goPlannerFixture(); err != nil {
				fmt.Fprintf(stderr, "GoPlannerFixture: %v\n", err)
				return 1
			}
			return writeOutput(stdout, stderr, "PASS GoPlannerFixture\n")
		case "--fixture-go-planner-pass":
			if err := goPlannerPassFixture(); err != nil {
				fmt.Fprintf(stderr, "GoPlannerPassFixture: %v\n", err)
				return 1
			}
			return writeOutput(stdout, stderr, "PASS GoPlannerPassFixture\n")
		case "--fixture-go-gate":
			if err := goGateFixture(); err != nil {
				fmt.Fprintf(stderr, "GoGateFixture: %v\n", err)
				return 1
			}
			return writeOutput(stdout, stderr, "PASS GoGateFixture\n")
		case gateHealthArg:
			if err := goHealthFixture(); err != nil {
				fmt.Fprintf(stderr, "GoHealthFixture: %v\n", err)
				return 1
			}
			return writeOutput(stdout, stderr, gateHealthLine)
		case "--fixture-go-gate-policy":
			if err := goGatePolicyFixture(); err != nil {
				fmt.Fprintf(stderr, "GoGatePolicyFixture: %v\n", err)
				return 1
			}
			return writeOutput(stdout, stderr, "PASS GoGatePolicyFixture\n")
		case "--fixture-go-git-objects":
			if err := goGitObjectsFixture(); err != nil {
				fmt.Fprintf(stderr, "GoGitObjectsFixture: %v\n", err)
				return 1
			}
			return writeOutput(stdout, stderr, "PASS GoGitObjectsFixture\n")
		case "--fixture-go-git-storage":
			if err := goGitStorageFixture(); err != nil {
				fmt.Fprintf(stderr, "GoGitStorageFixture: %v\n", err)
				return 1
			}
			return writeOutput(stdout, stderr, "PASS GoGitStorageFixture\n")
		case "--fixture-go-git-pin":
			if err := goGitPinFixture(); err != nil {
				fmt.Fprintf(stderr, "GoGitPinFixture: %v\n", err)
				return 1
			}
			return writeOutput(stdout, stderr, "PASS GoGitPinFixture\n")
		case "--fixture-go-queue-replay-dispatch":
			if err := goQueueReplayDispatchFixture(); err != nil {
				fmt.Fprintf(stderr, "GoQueueReplayDispatchFixture: %v\n", err)
				return 1
			}
			return writeOutput(stdout, stderr, "PASS GoQueueReplayDispatchFixture\n")
		case "--fixture-go-queue-command":
			if err := goQueueCommandFixture(); err != nil {
				fmt.Fprintf(stderr, "GoQueueCommandFixture: %v\n", err)
				return 1
			}
			return writeOutput(stdout, stderr, "PASS GoQueueCommandFixture\n")
		case "--fixture-go-run-queue":
			if err := goRunQueueFixture(); err != nil {
				fmt.Fprintf(stderr, "GoRunQueueFixture: %v\n", err)
				return 1
			}
			return writeOutput(stdout, stderr, "PASS GoRunQueueFixture\n")
		case "--fixture-go-git-land":
			if err := goGitLandFixture(); err != nil {
				fmt.Fprintf(stderr, "GoGitLandFixture: %v\n", err)
				return 1
			}
			return writeOutput(stdout, stderr, "PASS GoGitLandFixture\n")
		}
	}
	fmt.Fprint(stderr, usage)
	return 2
}

func writeOutput(stdout, stderr io.Writer, text string) int {
	if _, err := io.WriteString(stdout, text); err != nil {
		fmt.Fprintf(stderr, "write output: %v\n", err)
		return 1
	}
	return 0
}

func selfcheck(stdout, stderr io.Writer) int {
	const expectedUsage = usage
	cases := []struct {
		args   []string
		status int
		out    string
		err    string
	}{
		{[]string{"--version"}, 0, "maxxing-go 0.1.0\n", ""},
		{[]string{"--help"}, 0, expectedUsage, ""},
		{nil, 2, "", expectedUsage},
		{[]string{"help"}, 2, "", expectedUsage},
		{[]string{"--version", "--help"}, 2, "", expectedUsage},
	}
	for _, tc := range cases {
		var out, errOut bytes.Buffer
		status := run(tc.args, &out, &errOut)
		if status != tc.status || out.String() != tc.out || errOut.String() != tc.err {
			fmt.Fprintf(stderr, "selfcheck failed for %q: status=%d stdout=%q stderr=%q\n", tc.args, status, out.String(), errOut.String())
			return 1
		}
	}
	var out, errOut bytes.Buffer
	if status := run([]string{"--fixture-go-command"}, &out, &errOut); status != 0 || out.String() != "PASS GoCommandFixture\n" || errOut.Len() != 0 {
		fmt.Fprintf(stderr, "selfcheck failed for command: status=%d stdout=%q stderr=%q\n", status, out.String(), errOut.String())
		return 1
	}
	out.Reset()
	errOut.Reset()
	if status := run([]string{"--fixture-go-contracts"}, &out, &errOut); status != 0 || out.String() != "PASS GoContractsFixture\n" || errOut.Len() != 0 {
		fmt.Fprintf(stderr, "selfcheck failed for contracts: status=%d stdout=%q stderr=%q\n", status, out.String(), errOut.String())
		return 1
	}
	out.Reset()
	errOut.Reset()
	if status := run([]string{"--fixture-go-queue-replay-dispatch"}, &out, &errOut); status != 0 || out.String() != "PASS GoQueueReplayDispatchFixture\n" || errOut.Len() != 0 {
		fmt.Fprintf(stderr, "selfcheck failed for queue replay dispatch: status=%d stdout=%q stderr=%q\n", status, out.String(), errOut.String())
		return 1
	}
	out.Reset()
	errOut.Reset()
	if status := run([]string{"--fixture-go-queue-command"}, &out, &errOut); status != 0 || out.String() != "PASS GoQueueCommandFixture\n" || errOut.Len() != 0 {
		fmt.Fprintf(stderr, "selfcheck failed for queue command: status=%d stdout=%q stderr=%q\n", status, out.String(), errOut.String())
		return 1
	}
	out.Reset()
	errOut.Reset()
	if status := run([]string{"--fixture-go-run-queue"}, &out, &errOut); status != 0 || out.String() != "PASS GoRunQueueFixture\n" || errOut.Len() != 0 {
		fmt.Fprintf(stderr, "selfcheck failed for run-queue: status=%d stdout=%q stderr=%q\n", status, out.String(), errOut.String())
		return 1
	}
	out.Reset()
	errOut.Reset()
	if status := run([]string{"--fixture-go-git-land"}, &out, &errOut); status != 0 || out.String() != "PASS GoGitLandFixture\n" || errOut.Len() != 0 {
		fmt.Fprintf(stderr, "selfcheck failed for git land: status=%d stdout=%q stderr=%q\n", status, out.String(), errOut.String())
		return 1
	}
	return writeOutput(stdout, stderr, "selfcheck passed\n")
}

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}
