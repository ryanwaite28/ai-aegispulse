#!/usr/bin/env bash
# Sourced by ci/deploy.sh and ci/rollback.sh. kube_login dev|prod: sets ns and KUBECONFIG (a 0600 file in $work) for the
# namespace-scoped CI deployer. Token from AEGIS_DEPLOY_SA_TOKEN_{DEV,PROD} (MB-12); API and CA default to in-cluster.
# The token reaches only that file (bash printf builtin: never argv), and is unset afterwards.
kube_login() { # needs $work (a private temp dir) from the caller
  local env="$1" token_var token api ca
  : "${work:?kube_login needs \$work}"
  case "$env" in
    dev) ns=aegispulse-dev; token_var=AEGIS_DEPLOY_SA_TOKEN_DEV ;;
    prod) ns=aegispulse; token_var=AEGIS_DEPLOY_SA_TOKEN_PROD ;;
    *) echo "usage: dev|prod" >&2; return 2 ;;
  esac
  token="${!token_var:-}"
  [[ -n "$token" ]] || { echo "kube_login: $token_var is not set (MB-12)" >&2; return 2; }
  api="${K8S_API_SERVER:-https://kubernetes.default.svc}"
  ca="${K8S_CA_CERT:-/var/run/secrets/kubernetes.io/serviceaccount/ca.crt}"
  [[ -s "$ca" ]] || { echo "kube_login: cluster CA not found at $ca (set K8S_CA_CERT)" >&2; return 2; }
  export KUBECONFIG="$work/kubeconfig"
  (umask 077
   printf 'apiVersion: v1\nkind: Config\nclusters: [{name: c, cluster: {server: "%s", certificate-authority-data: "%s"}}]\nusers: [{name: u, user: {token: "%s"}}]\ncontexts: [{name: x, context: {cluster: c, user: u, namespace: "%s"}}]\ncurrent-context: x\n' \
     "$api" "$(base64 < "$ca" | tr -d '\n')" "$token" "$ns" > "$KUBECONFIG")
  unset token
  kubectl -n "$ns" auth can-i create deployments >/dev/null \
    || { echo "kube_login: the $env deployer cannot deploy into $ns (token/MB-07)" >&2; return 1; }
}
