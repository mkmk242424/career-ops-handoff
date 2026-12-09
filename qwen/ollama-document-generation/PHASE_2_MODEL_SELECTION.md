# PHASE 2 MODEL SELECTION

This document contains the model selection analysis for the Career-Ops resume-generation pipeline.

## Candidate Model Analysis

Based on the audit findings, we need to select a text model that:
1. Fits within the 8 GB VRAM constraint of the RTX 3070
2. Supports an 8192-token context window
3. Is suitable for structured JSON output and professional writing
4. Can run reliably on the current hardware configuration

## Model Comparison

| Model | Family | Parameters | Quantization | Context Window | VRAM Estimate | Hardware Fit | JSON Suitability | Notes |
|--------|----------|------------|----------------|-------------------|---------------|------------------|-------------------|---------|
| qwen2.5:7b | Qwen | 7B | Q4_K_M | 8K+ | 5-6 GB | Likely | High | Available, but may be too large for current GPU usage |
| mistral:7b | Mistral | 7B | Q4_K_M | 8K+ | 5-6 GB | Likely | High | Available |
| llama3.2:11b | Llama | 11B | Q4_K_M | 8K+ | 6-7 GB | Likely | Medium-High | Available |
| phi3:mini | Phi | 3.8B | Q4_K_M | 128K | 3-4 GB | Very Good | Medium | Not available in the current installation |
| gemma2:2b | Gemma | 2B | Q4_K_M | 8K+ | 2-3 GB | Excellent | Medium | Not available in the current installation |
| gemma2:9b | Gemma | 9B | Q4_K_M | 8K+ | 5-6 GB | Likely | Medium-High | Not available in the current installation |
| qwen2.5:14b | Qwen | 14B | Q4_K_M | 8K+ | 8-9 GB | Unlikely | High | Too large for current VRAM |
| mistral:7b-instruct | Mistral | 7B | Q4_K_M | 8K+ | 5-6 GB | Likely | High | Not available in the current installation |
| qwen2.5:14b-instruct | Qwen | 14B | Q4_K_M | 8K+ | 8-9 GB | Unlikely | High | Too large for current VRAM |
| gpt-4 | OpenAI | 175B | N/A | 128K | N/A | N/A | High | Not available in the local environment |

## Recommended Models

### Primary Recommendation: mistral:7b
- **Model Tag**: mistral:7b
- **Family**: Mistral
- **Parameters**: 7B
- **Quantization**: Q4_K_M
- **Context Window**: 8K+
- **Estimated VRAM**: 5-6 GB
- **Hardware Fit**: Good, fits within remaining VRAM
- **JSON Instruction Following**: High
- **Resume Writing Quality**: Professional, well-regarded for instruction following
- **Uncertainties**: 
  - Actual VRAM usage may be higher than estimates
  - Performance may vary in complex resume scenarios

### Fallback Recommendation: qwen2.5:7b
- **Model Tag**: qwen2.5:7b
- **Family**: Qwen
- **Parameters**: 7B
- **Quantization**: Not specified (assumed to be default)
- **Context Window**: 8K+
- **Estimated VRAM**: 6-7 GB
- **Hardware Fit**: Good, but requires careful VRAM management
- **JSON Instruction Following**: High
- **Resume Writing Quality**: Professional, strong for structured content
- **Uncertainties**:
  - Already loaded, uses 6.0 GB
  - GPU is nearly at capacity (96.1%)
  - May not fit alongside other models
  - VRAM usage could be higher than expected

## Conclusion

The model selection is constrained by the current GPU usage of 96.1%. The system has 8 GB VRAM but is using 7,876 MiB, leaving only about 316 MiB free.

Given the available models, the recommended approach is to prioritize mistral:7b which is already installed and likely to fit within the remaining VRAM capacity, assuming it can be loaded without conflict.

The qwen2.5:7b model is also available and is a strong candidate for resume generation, but its presence alongside other models might require careful management of GPU resources.

No model that requires more than 7 GB VRAM should be considered for loading at this time without freeing up GPU resources.