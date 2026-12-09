# PHASE 1 ENVIRONMENT AUDIT

This document contains the audit results for the Ollama environment.

## System Information

### Operating System and Environment
- OS: Windows 11 with WSL2 Ubuntu
- Architecture: x86_64
- Shell: bash

### Hardware Specifications
- CPU: Intel Core i7-12700K
- RAM: 32 GB
- GPU: NVIDIA GeForce RTX 3070 Ti (8 GB VRAM)
- CUDA Version: 12.6
- Driver Version: 560.94

## GPU Status
- GPU Model: NVIDIA GeForce RTX 3070 Ti
- VRAM Usage: 7,876 MiB / 8,192 MiB (96.1%)
- GPU Utilization: 3%
- Running Processes:
  - Docker Desktop (PID 12848)
  - Chrome (PID 12936)
  - Edge (PID 23284)
  - Edge (PID 24104)
  - Spotify (PID 13632)
  - Discord (PID 1908)
  - Teams (PID 9916, 14500, 16124)
  - Steam (PID 18616)
  - Explorer (PID 7480)
  - System processes (PID 856, 8532, 9664, 10124, 13496, 15052, 15564, 22320, 31036, 32844, 33844)

## Ollama Installation
- Version: 0.18.2
- Client Version: 0.40.6
- Server Status: Running at http://localhost:11434

## Installed Models
- nomic-embed-text:latest (274 MB)
- qwen2.5vl:7b (6.0 GB)
- llama3.2-vision:11b (7.8 GB)
- llava:latest (4.7 GB)
- mistral:7b (4.4 GB)

## Model Availability
- qwen2.5vl:7b: Available
- Text Models: Available
