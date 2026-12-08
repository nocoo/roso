package main

import (
	"fmt"
	"net/http"
	"os"

	"github.com/nocoo/roso/apps/macos/internal/bridge"
)

func main() {
	port := os.Getenv("ROSO_HELPER_PORT")
	if port == "" {
		port = "47068"
	}
	addr := "127.0.0.1:" + port
	fmt.Printf("roso-macos helper listening on http://%s\n", addr)
	if err := http.ListenAndServe(addr, bridge.NewHandler()); err != nil {
		fmt.Fprintf(os.Stderr, "helper exited: %v\n", err)
		os.Exit(1)
	}
}
