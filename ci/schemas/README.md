# kubeconform schemas for CRDs (ci/lint-k8s.sh)

| File | Source |
|---|---|
| `infisicalsecret_v1alpha1.json` | Infisical `secrets-operator` Helm chart **0.11.18** (the version installed at MB-05), `templates/infisicalsecret-crd.yaml`, converted by `ci/lib/crd_to_schema.py` (strict: unknown fields fail). Regenerate when the operator is upgraded. |
