//go:build !linux

package main

import "errors"

func execServer() error {
	return errors.New("server execution requires Linux")
}

func runSupervisor() error {
	return errors.New("the microVM guest supervisor requires Linux")
}

func runEnclaveExec([]string) error {
	return errors.New("the microVM guest supervisor requires Linux")
}
