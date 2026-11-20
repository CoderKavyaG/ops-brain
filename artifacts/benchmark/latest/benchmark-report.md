# Ops Brain — Gold Benchmark Evaluation Report

**Dataset**: 1.0.0 (Development / Evaluation Benchmark)  
**Model / Gateway**: OpenRouter (baidu/ernie-5.5-flash-preview:free)  
**Evaluation Timestamp**: 2026-11-20T01:07:47.643Z  
**Examples Processed**: 21 (21 succeeded, 0 failed)  

---

## 1. Overall Performance Summary

| Metric | Score | Detail (Numerator / Denominator) |
| :--- | :--- | :--- |
| **Task Precision** | 100.0% | 20 TP / 20 Extracted |
| **Task Recall** | 100.0% | 20 TP / 20 Expected |
| **Task F1 Score** | 100.0% | Harmonic mean of precision & recall |
| **Owner Accuracy** | 95.0% | Evaluated on correctly matched tasks |
| **Owner Coverage** | 85.0% | Resolved or legitimate UNASSIGNED |
| **Date Accuracy** | 80.0% | Evaluated on correctly matched tasks |
| **Date Coverage** | 70.0% | Resolved or legitimate UNSET |
| **Project Accuracy** | 90.0% | Evaluated on correctly matched tasks |
| **Project Coverage** | 90.0% | Resolved or legitimate UNASSIGNED |
| **Dependency Precision** | 40.0% | Matched deps / Extracted deps |
| **Dependency Recall** | 100.0% | Matched deps / Expected deps |
| **Dependency F1** | 57.1% | Harmonic mean of dep precision & recall |
| **False Commitment Rate** | 0.0% | 0 FP / 20 Extracted |
| **Unsupported Owner Rate** | 0.0% | Hallucinated owners on UNASSIGNED tasks |
| **Unsupported Date Rate** | 0.0% | Hallucinated dates on UNSET tasks |
| **Evidence Provenance Rate** | 100.0% | Verbatim quotes verified in source notes |
| **Ambiguity Precision** | 53.8% | Correctly flagged / Total flagged ambiguity |
| **Ambiguity Recall** | 100.0% | Correctly flagged / Total expected ambiguity |
| **Ambiguity F1** | 70.0% | Harmonic mean of ambiguity prec & rec |

---

## 2. Failures & Malformed Outputs (0)

_No extraction failures or malformed outputs occurred._

---

## 3. Error Classifications

| Error Category | Count | Description |
| :--- | :--- | :--- |
| `MISSED_COMMITMENT` | 0 | |
| `FALSE_COMMITMENT` | 0 | |
| `WRONG_OWNER` | 1 | |
| `UNSUPPORTED_OWNER` | 0 | |
| `WRONG_DATE` | 4 | |
| `UNSUPPORTED_DATE` | 0 | |
| `WRONG_PROJECT` | 2 | |
| `MISSED_DEPENDENCY` | 0 | |
| `FALSE_DEPENDENCY` | 3 | |
| `AMBIGUOUS_REFERENCE_NOT_FLAGGED` | 0 | |
| `EVIDENCE_NOT_FOUND` | 0 | |
| `NEGATION_MISINTERPRETED` | 0 | |
| `CONDITIONAL_COMMITMENT_MISINTERPRETED` | 0 | |
