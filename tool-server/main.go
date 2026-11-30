package main

import (
	"fmt"
	"os"
)

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintf(os.Stderr, "usage: tool-server <daemon|bridge>\n")
		os.Exit(2)
	}
	switch os.Args[1] {
	case "daemon":
		if err := runDaemon(); err != nil {
			fmt.Fprintf(os.Stderr, "tool-server daemon error: %v\n", err)
			os.Exit(1)
		}
	case "bridge":
		if err := runBridge(); err != nil {
			fmt.Fprintf(os.Stderr, "tool-server bridge error: %v\n", err)
			os.Exit(1)
		}
	default:
		fmt.Fprintf(os.Stderr, "unknown subcommand: %s\n", os.Args[1])
		os.Exit(2)
	}
}
