// Copyright 2025, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

package wshremote

import (
	"context"
	"log"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"
	"github.com/shirou/gopsutil/v4/cpu"
	"github.com/shirou/gopsutil/v4/mem"
	"github.com/wavetermdev/waveterm/pkg/wps"
	"github.com/wavetermdev/waveterm/pkg/wshrpc"
	"github.com/wavetermdev/waveterm/pkg/wshrpc/wshclient"
	"github.com/wavetermdev/waveterm/pkg/wshutil"
)

const BYTES_PER_GB = 1073741824

var nvidiaSmiResult = sync.OnceValues(func() (string, bool) {
	// Detect nvidia-smi on first use. The lookup runs once per connserver
	// lifetime and the result is cached — if the driver is installed
	// mid-session, the GPU widget won't recover until the user restarts
	// the connection. That's an acceptable trade-off; do not remove the
	// OnceValues in the name of "recovery" because the cost of repeated
	// LookPath calls on every sysinfo tick would dominate the budget.
	candidates := []string{
		"nvidia-smi", // PATH lookup
		"/usr/bin/nvidia-smi",
		"/usr/local/bin/nvidia-smi",
		"/usr/lib/nvidia/bin/nvidia-smi",
		"/usr/local/cuda/bin/nvidia-smi",
	}
	for _, p := range candidates {
		if p == "nvidia-smi" {
			if resolved, err := exec.LookPath(p); err == nil {
				log.Printf("sysinfo: nvidia-smi detected at %s\n", resolved)
				return resolved, true
			}
			continue
		}
		if _, err := os.Stat(p); err == nil {
			log.Printf("sysinfo: nvidia-smi detected at %s (non-PATH)\n", p)
			return p, true
		}
	}
	// Distinguish "not installed" from "installed but failing" for
	// operators debugging "why is the GPU widget empty on this machine?"
	// The frontend shows a generic "Install NVIDIA drivers" message when
	// gpu:available is missing; this log line gives the on-disk truth.
	log.Printf("sysinfo: nvidia-smi not found in PATH or fallback locations; GPU monitoring disabled\n")
	return "", false
})

func getCpuData(values map[string]float64) {
	percentArr, err := cpu.Percent(0, false)
	if err != nil {
		return
	}
	if len(percentArr) > 0 {
		values[wshrpc.TimeSeries_Cpu] = percentArr[0]
	}
	percentArr, err = cpu.Percent(0, true)
	if err != nil {
		return
	}
	for idx, percent := range percentArr {
		values[wshrpc.TimeSeries_Cpu+":"+strconv.Itoa(idx)] = percent
	}
}

func getMemData(values map[string]float64) {
	memData, err := mem.VirtualMemory()
	if err != nil {
		return
	}
	values["mem:total"] = float64(memData.Total) / BYTES_PER_GB
	values["mem:available"] = float64(memData.Available) / BYTES_PER_GB
	values["mem:used"] = float64(memData.Used) / BYTES_PER_GB
	values["mem:free"] = float64(memData.Free) / BYTES_PER_GB
}


func parseGpuFloat(s string) (float64, bool) {
	s = strings.TrimSpace(s)
	if s == "" || s == "[N/A]" || s == "N/A" {
		return 0, false
	}
	v, err := strconv.ParseFloat(s, 64)
	if err != nil {
		return 0, false
	}
	return v, true
}

func getGpuData(values map[string]float64) {
	nvidiaSmiPath, ok := nvidiaSmiResult()
	if !ok {
		return
	}
	// Run nvidia-smi with a context timeout so a hung NVIDIA driver (driver
	// wedged, GPU in a bad state) would otherwise stall the entire sysinfo
	// loop and starve CPU/mem updates for the connection. Stderr is
	// captured separately so NVML-load errors, driver-mismatch messages,
	// and permission denials surface in the wsh log instead of being
	// silently dropped — the most common debug case (driver missing or
	// version-mismatched) was previously indistinguishable from a working
	// idle GPU.
	nvidiaCtx, cancel := context.WithTimeout(context.Background(), 800*time.Millisecond)
	defer cancel()
	var stderrBuf strings.Builder
	cmd := exec.CommandContext(nvidiaCtx, nvidiaSmiPath,
		"--query-gpu=utilization.gpu,utilization.memory,memory.total,memory.used,temperature.gpu,power.draw,power.limit,fan.speed",
		"--format=csv,noheader,nounits",
	)
	cmd.Stderr = &stderrBuf
	out, err := cmd.Output()
	if err != nil {
		if stderr := strings.TrimSpace(stderrBuf.String()); stderr != "" {
			log.Printf("sysinfo: nvidia-smi failed: %v; stderr: %s\n", err, stderr)
		}
		return
	}
	line := strings.TrimSpace(string(out))
	if line == "" {
		return
	}
	// Single-GPU only; multi-GPU support is not implemented. The constant
	// TimeSeries_Gpu is singular for the same reason. A future
	// multi-GPU implementation would emit gpu:0, gpu:1, ... keys
	// alongside the singular TimeSeries_Gpu for backward compatibility.
	if nl := strings.IndexByte(line, '\n'); nl >= 0 {
		line = line[:nl]
	}
	fields := strings.Split(line, ",")
	if len(fields) < 8 {
		return
	}
	// Require the two critical fields (utilization.gpu and memory.total) to
	// parse cleanly before advertising GPU availability. A future nvidia-smi
	// that returns 8 fields with [N/A] or [Not Supported] in those positions
	// would otherwise leave gpu:available=1 with every other value defaulting
	// to 0 — the frontend would then render an empty "GPU 0%, 0°C, 0W" idle
	// snapshot that's indistinguishable from a real idle state. Refusing the
	// partial path means the frontend falls back to its "no GPU" copy.
	util, utilOk := parseGpuFloat(fields[0])
	memTotal, memTotalOk := parseGpuFloat(fields[2])
	if !utilOk || !memTotalOk {
		return
	}
	values["gpu:available"] = 1
	values[wshrpc.TimeSeries_Gpu] = util
	values["gpu:memtotal"] = memTotal / 1024 // MiB -> GiB
	if v, ok := parseGpuFloat(fields[1]); ok {
		values["gpu:memutil"] = v
	}
	if v, ok := parseGpuFloat(fields[3]); ok {
		values["gpu:memused"] = v / 1024
	}
	if v, ok := parseGpuFloat(fields[4]); ok {
		values["gpu:temp"] = v
	}
	if v, ok := parseGpuFloat(fields[5]); ok {
		values["gpu:power"] = v
	}
	if v, ok := parseGpuFloat(fields[6]); ok {
		values["gpu:powerlimit"] = v
	}
	if v, ok := parseGpuFloat(fields[7]); ok {
		values["gpu:fan"] = v
	}
}

func generateSingleServerData(client *wshutil.WshRpc, connName string) {
	now := time.Now()
	values := make(map[string]float64)
	getCpuData(values)
	getMemData(values)
	getGpuData(values)
	tsData := wshrpc.TimeSeriesData{Ts: now.UnixMilli(), Values: values}
	event := wps.WaveEvent{
		Event:   wps.Event_SysInfo,
		Scopes:  []string{connName},
		Data:    tsData,
		Persist: 1024,
	}
	wshclient.EventPublishCommand(client, event, &wshrpc.RpcOpts{NoResponse: true})
}

func RunSysInfoLoop(client *wshutil.WshRpc, connName string) {
	defer func() {
		log.Printf("sysinfo loop ended conn:%s\n", connName)
	}()
	for {
		generateSingleServerData(client, connName)
		time.Sleep(1 * time.Second)
	}
}
