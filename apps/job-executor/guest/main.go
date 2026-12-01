// This binary lives inside the untrusted guest. The external controller limits
// transferred bytes, observes the instance, owns credentials and settles usage.
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"syscall"
	"time"
)

const workspace = "/tmp/omh-job"
const in = workspace + "/input"
const out = workspace + "/output"
const manifest = in + "/manifest.json"
const maxBytes = 64 << 20
const maxManifest = 64 << 10

var invalid = errors.New("invalid file handoff")
var namePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)

type output struct {
	Path      string `json:"path"`
	MediaType string `json:"media_type"`
	Size      int64  `json:"size_bytes"`
}
type outputs struct {
	Outputs []output `json:"outputs"`
}

func regular(name string) (*os.File, int64, error) {
	if !namePattern.MatchString(name) {
		return nil, 0, invalid
	}
	// Keep the directory FD stable across lookups, reject link or device output,
	// and avoid blocking forever opening a FIFO supplied by a guest program.
	dir, err := syscall.Open(out, syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_RDONLY|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, 0, err
	}
	defer syscall.Close(dir)
	fd, err := syscall.Openat(dir, name, syscall.O_NOFOLLOW|syscall.O_RDONLY|syscall.O_CLOEXEC|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, 0, err
	}
	f := os.NewFile(uintptr(fd), name)
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Sys().(*syscall.Stat_t).Nlink != 1 || info.Size() > maxBytes {
		f.Close()
		return nil, 0, invalid
	}
	return f, info.Size(), nil
}
func writeInput(path string, max int64) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	n, err := io.Copy(f, io.LimitReader(os.Stdin, max+1))
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if n > max {
		return invalid
	}
	return closeErr
}
func list() error {
	f, n, err := regular("outputs.json")
	if err != nil {
		return err
	}
	defer f.Close()
	if n > maxManifest {
		return invalid
	}
	input, err := io.ReadAll(io.LimitReader(f, maxManifest+1))
	if err != nil || len(input) > maxManifest {
		return invalid
	}
	var m outputs
	if json.Unmarshal(input, &m) != nil || len(m.Outputs) < 1 || len(m.Outputs) > 16 {
		return invalid
	}
	seen := map[string]bool{}
	var total int64
	for i, entry := range m.Outputs {
		if seen[entry.Path] || entry.Path == "outputs.json" {
			return invalid
		}
		seen[entry.Path] = true
		file, size, err := regular(entry.Path)
		if err != nil {
			return err
		}
		file.Close()
		total += size
		if total > maxBytes {
			return invalid
		}
		m.Outputs[i].Size = size
	}
	return json.NewEncoder(os.Stdout).Encode(m)
}
func run(args []string) error {
	if len(args) == 0 {
		return invalid
	}
	switch args[0] {
	case "idle":
		// Each customer image has this process as PID 1, retaining its OCI user,
		// working directory and image-defined environment.
		for {
			time.Sleep(time.Hour)
		}
	case "prepare":
		for _, dir := range []string{workspace, in, out} {
			if err := os.Mkdir(dir, 0700); err != nil {
				return err
			}
		}
		return nil
	case "input":
		if len(args) != 2 {
			return invalid
		}
		i, err := strconv.Atoi(args[1])
		if err != nil || i < 0 || i >= 16 || strconv.Itoa(i) != args[1] {
			return invalid
		}
		return writeInput(filepath.Join(in, args[1]), maxBytes)
	case "manifest":
		return writeInput(manifest, maxManifest*2)
	case "run":
		if len(args) < 2 {
			return invalid
		}
		// Provider exec starts in a fresh environment. Preserve only the pinned
		// image environment and its original working directory, taken from PID 1.
		wd, err := os.Readlink("/proc/1/cwd")
		if err != nil {
			return err
		}
		if err = os.Chdir(wd); err != nil {
			return err
		}
		raw, err := os.ReadFile("/proc/1/environ")
		if err != nil {
			return err
		}
		env := []string{}
		for _, part := range bytes.Split(raw, []byte{0}) {
			if len(part) > 0 {
				env = append(env, string(part))
				if v, ok := bytes.CutPrefix(part, []byte("PATH=")); ok {
					if err = os.Setenv("PATH", string(v)); err != nil {
						return err
					}
				}
			}
		}
		program, err := exec.LookPath(args[1])
		if err != nil {
			return err
		}
		return syscall.Exec(program, append(args[1:], manifest, out), env)
	case "outputs":
		return list()
	case "output":
		if len(args) != 2 || args[1] == "outputs.json" {
			return invalid
		}
		f, n, err := regular(args[1])
		if err != nil {
			return err
		}
		defer f.Close()
		_, err = io.CopyN(os.Stdout, f, n)
		return err
	}
	return invalid
}
func main() {
	if err := run(os.Args[1:]); err != nil {
		os.Exit(1)
	}
}
