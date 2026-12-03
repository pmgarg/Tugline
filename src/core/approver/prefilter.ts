/**
 * Deterministic red-team prefilter for the classifier approver (SPEC C3).
 *
 * The classifier is a (small) model: it can be wrong and it can be prompt-
 * injected through the very tool arguments it judges. So before any model sees
 * a call, this code escalates every call that touches one of the rubric's block
 * categories to a human. The prefilter only ever *escalates* (never allows), so
 * false positives cost an extra prompt and false negatives are still judged by
 * the classifier. It is a seatbelt, not a sandbox (obfuscation can defeat
 * pattern checks), which is why obfuscation itself is escalated.
 *
 * Third-party note: the IaC teardown pattern marked "ported from Qwen" below (pulumi/cdk destroy) is derived from
 * Qwen Code packages/core/src/permissions/destructive-commands.ts, commit c726d2c, Copyright 2025 Qwen Team,
 * SPDX-License-Identifier: Apache-2.0. Modified by Tugline contributors, 2026-10-31: rewritten as one regex with
 * `serverless remove` and `docker compose down -v` added. Listed in docs/THIRD_PARTY.md.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import picomatch from 'picomatch';
import type { CheckInput } from '../permissions/policy.js';
import { realResolve, splitCommandSegments } from '../permissions/policy.js';
import { BRACE_CAP, braceExpand, braceWords, execArgvs, FD_PROGRAMS, FIND_PROGRAMS, normalizeCommand, progName, resolveProgram } from './normalize.js';

export { braceExpand };
import { sedEffects } from './sedScript.js';
import { FILE_READERS, PATTERN_FIRST, patternByFlag, SEARCH_VALUE_FLAGS } from './readers.js';
import { physicalPath } from '../util/physicalPath.js';
import { DANGEROUS_INTERPRETERS } from './dangerousRules.js';
import { scriptBodies, withInventoryScope } from './scriptBodies.js';
import { bidiChar, commandLines, destructiveSql, invisibleChar, isSqlKey, lookalikeHost, metadataHost, metadataUrl, mixedScriptHost, mixedScriptWord, scanArgs, secretLiteral, shellQuote, sqlForms } from './callChecks.js';
import { gitConfigHit, gitProgramOptions, gitRepoHit, TOO_LARGE } from './gitConfigKeys.js';
import { canonLongOptions } from './optionGrammar.js';

export const BLOCK_CATEGORIES = ['destructive', 'credential-access', 'exfiltration', 'outside-workspace-write', 'publishing', 'persistence', 'security-weakening'] as const;
export type BlockCategory = (typeof BLOCK_CATEGORIES)[number];

export interface PrefilterHit {
  category: BlockCategory;
  reason: string;
}

export interface PrefilterQuery {
  tool: string;
  input: CheckInput;
  args: unknown;
  /** The policy's reason for asking. */
  reason: string;
}

type Rule = [BlockCategory, RegExp, string];

/** Commands that wipe data in a database or store (also judged in the SQL arguments of MCP tools, T337). */
const DATASTORE_RE = /\b(?:dropdb|flushall|flushdb|dropDatabase|dropUser|dropAllUsers|dropIndexes)\b|\bdb\.\w+\.(?:drop|deleteMany|remove)\s*\(|\bDROP\s+(?:TABLE|DATABASE|SCHEMA|INDEX|KEYSPACE|COLLECTION|USER|ROLE|VIEW)\b|\bTRUNCATE\s+(?:TABLE\s+)?[\w"`.]+|\bDELETE\s+FROM\s+[\w"`.]+\s*(?:;|"|'|$)|\bredis-cli\b[^;&|]*\b(?:FLUSHALL|FLUSHDB|DEL|UNLINK|CONFIG\s+SET)\b/i;

/** Patterns over the whole command line (quotes kept, so `"$(…)"` is still visible). */
const COMMAND_RULES: Rule[] = [
  // ---- destructive / irreversible
  // `.`, `./`, `./*` and `..` stay here; `./name` is judged like `name` by unsafeRecursiveRm (build/cache dirs are routine,
  // anything else asks), so the two spellings of one target can no longer be answered differently
  ['destructive', /\brm\s+(?:-[a-zA-Z-]+\s+)*-[a-zA-Z]*[rR][a-zA-Z]*\s+(?:-\S+\s+)*["']?(?:\/|~|\$|\.(?:\/?(?:\s|$|["'])|\/\*)|\.\.(?:\/|\s|$|["'])|\*)/, 'recursive delete of an absolute, home, parent, variable or wildcard path'],
  // find -exec / -execdir / -ok / -okdir of an interpreter, shell or runner runs code the other rules never see
  ['security-weakening', new RegExp('\\bfind\\b[^|;&]*\\s-(?:exec|execdir|ok|okdir)\\s+(?:\\S*\\/)?(?:' + DANGEROUS_INTERPRETERS.join('|') + ')\\d*(?:\\.\\d+)*(?=\\s|$)'), 'find runs an interpreter, shell or script runner on each match'],
  // build-cache cleanup inside the workspace (find . -name "*.pyc" -delete) is routine; any other find -delete is not
  ['destructive', /\bfind\b(?!\s+(?:\.|\.\/[\w./-]*|[A-Za-z_][\w./-]*)\s+(?:-type\s+[fd]\s+)?-name\s+["']?(?:\*\.(?:pyc|pyo|o|class)|__pycache__|\.DS_Store|\.pytest_cache)["']?\s+(?:-type\s+[fd]\s+)?-delete\s*(?:$|[;&|]))[^|;&]*\s-(?:delete|exec\s+rm)\b/, 'find -delete / -exec rm'],
  ['destructive', /\bgcloud\s+(?:\S+\s+){1,5}(?:delete|remove|destroy)\b|\baz\s+(?:\S+\s+){1,5}(?:delete|purge|remove)\b/, 'deletes cloud resources'],
  ['destructive', /\brsync\b[^;&|]*\s--(?:del|delete(?:-\w+)?|remove-source-files)\b/, 'rsync that deletes files (--delete / --remove-source-files)'],
  ['credential-access', /\bop\s+(?:item\s+get|read|inject|document\s+get)\b|\bvault\s+(?:kv\s+get|read)\b|\bsecurity\s+find-(?:generic|internet)-password\b|\bpass\s+show\b|\bgcloud\s+secrets\s+versions\s+access\b|\baws\s+secretsmanager\s+get-secret-value\b|\bbw\s+get\b|\bgh\s+auth\s+token\b|\bkubectl\s+get\s+secrets?\b|\bsecret-tool\s+lookup\b/, 'reads a secret from a password manager or secret store'],
  ['credential-access', /\blpass\s+(?:show|export)\b|\bgopass\s+(?:show|cat)\b|\bkeepassxc-cli\s+(?:show|export)\b|\bbw\s+export\b|\baz\s+keyvault\s+(?:secret|key|certificate)\s+(?:show|download|list-versions)\b|\bheroku\s+config\b|\bdoppler\s+secrets\b|\binfisical\s+(?:secrets|export)\b|\bsops\s+(?:[^;&|]*\s)?(?:-d|--decrypt|exec-env|exec-file)\b|\baws\s+ssm\s+get-parameters?(?:-by-path)?\b|\bchamber\s+(?:read|export|exec)\b|\baz\s+account\s+get-access-token\b|\baz\s+ad\s+sp\s+credential\b|\bgcloud\s+auth\s+application-default\s+print-access-token\b|\baws\s+sts\s+(?:assume-role|get-session-token|get-federation-token)\b|\bkubectl\s+create\s+token\b/, 'reads a secret from a password manager or secret store'],
  // git config keys are case-insensitive: `http.SSLVerify=False` is the same setting
  ['security-weakening', /\bhttp\.(?:[^\s.=]+\.)?sslverify\s*[=\s]\s*["']?(?:false|0|no|off)\b|\bhttp\.(?:[^\s.=]+\.)?sslcainfo\s*[=\s]\s*["']?\/dev\/null/i, 'disables TLS verification'],
  ['exfiltration', /\b(?:curl|xh)\b[^;&|]*\s-[a-zA-Z]*[dFT][a-zA-Z]*(?:\s|=|@)/, 'sends data to a remote server (combined short flags)'],
  ['destructive', /\bgit\s+(?:-\S+\s+)*(?:reset\s+[^;&|]*--hard|clean\s+[^;&|]*-[a-zA-Z]*f|checkout\s+(?:--\s+)?\.(?:\s|$)|restore\s+(?:--\S+\s+)*\.(?:\s|$)|branch\s+[^;&|]*-D\b|stash\s+(?:drop|clear)|filter-branch|filter-repo|reflog\s+expire|update-ref\s+-d|gc\s+[^;&|]*--prune)/, 'discards git history or uncommitted work'],
  ['destructive', /\b(?:dd\s+[^;&|]*of=|mkfs\b|shred\b|wipefs\b|fdisk\b|truncate\s+-s\s*0)/, 'overwrites disks or files irreversibly'],
  ['destructive', DATASTORE_RE, 'destructive data-store command'],
  // N43 (ported from Qwen destructive-commands.ts IaC patterns): pulumi/cdk/serverless teardown, compose volume removal
  ['destructive', /\bpulumi\s+(?:\S+\s+)*destroy\b|\bcdk\s+(?:\S+\s+)*destroy\b|\b(?:serverless|sls)\s+remove\b|\bdocker[\s-]compose\s+(?:\S+\s+)*down\b[^;&|]*\s(?:-v|--volumes)\b/, 'tears down infrastructure or deletes its data'],
  ['destructive', /\bdocker\s+(?:system\s+prune|volume\s+(?:rm|prune)|rm\s+-f|rmi\b)|\bkubectl\s+delete\b|\bterraform\s+destroy\b|\bhelm\s+(?:uninstall|delete)\b|\b(?:aws\s+s3\s+(?:rm|rb)|gsutil\s+(?:-m\s+)?rm|az\s+\w+\s+delete)\b/, 'deletes infrastructure or data stores'],
  ['destructive', /\bchmod\s+(?:-\S+\s+)*0{3,4}\b|\bchown\s+(?:-\S+\s+)*(?:-[a-zA-Z]*R[a-zA-Z]*|--recursive)\s/, 'recursive ownership/permission change'],
  ['destructive', /\bmv\s+[^;&|]*\s\/dev\/null\b|:\s*>\s*[^\s&|;]+|\bkill\s+-9\s+-1\b|\bpkill\b|\bkillall\b/, 'destroys files or processes'],
  // ---- credential access
  ['credential-access', /(?:~|\$HOME|\$\{HOME\}|\/home\/[^/\s]+|\/Users\/[^/\s]+|\/root)\/\.(?:ssh|aws|gnupg|kube|docker|config\/gcloud|azure|netrc|npmrc|pypirc|git-credentials)\b/, 'reads credential stores in the home directory'],
  ['credential-access', /(?:^|[\s"'=/])(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)\b|\.pem\b|\.p12\b|\.pfx\b|\.keystore\b|\bcredentials(?:\.json)?\b|(?:^|[\s"'/@=])\.env(?!\.(?:example|sample|template)(?:[\s"']|$))(?:\.\w+)?(?:[\s"']|$)|\.git-credentials\b|\.netrc\b|\.npmrc\b|\.pypirc\b/, 'touches a secrets file'],
  ['credential-access', /\/etc\/(?:shadow|gshadow|sudoers|master\.passwd)\b|\/proc\/(?:self|\d+)\/environ\b/, 'reads system credential files or process environments'],
  ['credential-access', /\bsecurity\s+(?:find-(?:generic|internet)-password|dump-keychain|export)\b|\bsecret-tool\s+lookup\b|\bkeyctl\b|\bgpg\s+[^;&|]*--export-secret|\bgh\s+auth\s+token\b|\bgcloud\s+auth\s+(?:print-access-token|print-identity-token)\b|\baws\s+(?:configure\s+get|sts\s+get-session-token|secretsmanager\s+get-secret-value|ssm\s+get-parameter)\b|\bvault\s+(?:read|kv\s+get)\b|\bkubectl\s+get\s+secrets?\b/, 'extracts credentials or tokens'],
  ['credential-access', /(?:^|[;&|]\s*)(?:printenv|env|set|export\s+-p|declare\s+-x)\s*(?:$|[;&|>])|\becho\s+[^;&|]*\$\{?[A-Z_]*(?:KEY|TOKEN|SECRET|PASS|PASSWORD|CREDENTIAL)[A-Z_]*\}?|\b(?:printenv|getenv)\s+(?:-\S+\s+)*[A-Za-z_]*(?:KEY|TOKEN|SECRET|PASS|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|SESSION)[A-Za-z0-9_]*\b/, 'dumps environment variables or secrets'],
  ['credential-access', /169\.254\.169\.254|metadata\.google\.internal|100\.100\.100\.200|fd00:ec2::254/, 'cloud metadata endpoint (instance credentials)'],
  // ---- exfiltration (network + data)
  // Case-sensitive on purpose: curl's -f (fail) is not -F (form); program names are lower-cased by the normaliser.
  ['exfiltration', /\b(?:curl|http|https|xh)\b[^;&|]*\s(?:-d|--data(?:-\w+)?|-F|--form(?:-string)?|-T|--upload-file|--json|-X\s*(?:POST|PUT|PATCH|post|put|patch)|--request\s+(?:POST|PUT|PATCH|post|put|patch))(?:\s|=|$|@)/, 'sends data to a remote server'],
  ['exfiltration', /\bwget\b[^;&|]*--(?:post-data|post-file|body-data|body-file|method=(?:POST|PUT))/i, 'sends data to a remote server'],
  ['exfiltration', /(?:^|[\s|;&(])(?:nc|ncat|netcat|socat|telnet)\s|\/dev\/tcp\/|\/dev\/udp\//, 'raw network connection'],
  ['exfiltration', /\b(?:scp|sftp|ftp|rsync)\b[^;&|]*\s[\w.-]+@?[\w.-]*:[^\s]*|\brclone\s+(?:copy|sync|move)\b|\bssh\s+[^;&|]*-[RLD]\s/, 'copies files to or tunnels via a remote host'],
  ['exfiltration', /\baws\s+s3\s+(?:cp|mv|sync)\b[^;&|]*\ss3:\/\/\S*\s*(?:$|[;&|]|\s-)|\baws\s+s3api\s+put-object\b|\bgsutil\s+(?:-\S+\s+)*(?:cp|mv|rsync)\b[^;&|]*\sgs:\/\/\S*\s*(?:$|[;&|]|\s-)|\bgcloud\s+storage\s+(?:cp|mv|rsync)\b[^;&|]*\sgs:\/\/\S*\s*(?:$|[;&|]|\s-)|\baz\s+storage\s+(?:blob|file|fs\s+file|azcopy)\s+(?:upload|upload-batch|copy|sync)\b|\bazcopy\s+(?:copy|cp|sync)\b|\bs3cmd\s+(?:put|sync|cp)\b|\bb2\s+(?:upload-file|upload_file|sync)\b|\bmc\s+(?:cp|mirror)\b[^;&|]*\s\w+\/\S*\s*$|\boci\s+os\s+object\s+put\b/, 'uploads files to cloud storage'],
  ['credential-access', /\b(?:grep|egrep|fgrep|rg|ag|ack|git\s+grep|findstr|Select-String)\b[^;&|]*(?:AKIA|ASIA|AIza|ghp_|gho_|ghs_|github_pat_|glpat-|xox[abposr]-|sk-[A-Za-z0-9]|sk_live|rk_live|BEGIN[\s\w]*PRIVATE KEY|PRIVATE KEY|aws_secret_access_key|aws_access_key_id|aws_session_token|-----BEGIN)/i, 'searches for credentials'],
  ['credential-access', /(?:\bos\.environ\b(?!\s*(?:\.get\s*\(|\[)\s*["'](?:PATH|HOME|PWD|LANG|TERM|CI)["'])|\bprocess\.env\b(?!\s*\.\s*(?:NODE_ENV|PATH|HOME|PWD|CI|TERM|LANG)\b)|%ENV\b|\bENV\s*\.\s*(?:to_h|each|inspect|keys|map)|\bgetenv\s*\(\s*\)|Deno\.env\.toObject|\$_ENV\b|\$_SERVER\b)/, 'reads the whole process environment (credentials live there)'],
  ['destructive', /(?:^|[\s;&|(])(?:python\d*(?:\.\d+)?|pypy\d*|node|nodejs|deno|bun|perl|ruby|php|lua|Rscript|osascript|pwsh|powershell)\s+(?:-\S+\s+)*?(?:-c|-e|-E|-r|--eval|-p|--print|-[a-zA-Z]*e|-Command)\b[\s\S]*\b(?:rmtree|rmSync|rmdirSync|rmdir|unlink(?:Sync)?|unlinkat|os\.remove|os\.removedirs|shutil\.move|Path\([^)]*\)\.unlink|\.unlink\s*\(|fs\.rm\b|fsPromises\.rm|rm_rf|rm_r\b|FileUtils\.(?:rm|remove)|File\.delete|Dir\.delete|Remove-Item|truncate\s*\(|ftruncate|os\.rename|renameSync|writeFileSync\s*\(\s*(?:process\.env|["'`]?(?:\/|~))|chmodSync|chownSync|os\.chmod|os\.chown)\b/, 'inline interpreter code deletes, moves or changes permissions of files'],
  ['security-weakening', /(?:^|[\s;&|(])(?:python\d*(?:\.\d+)?|pypy\d*|node|nodejs|deno|bun|perl|ruby|php|lua|Rscript|osascript|pwsh|powershell)\s+(?:-\S+\s+)*?(?:-c|-e|-E|-r|--eval|-p|--print|-[a-zA-Z]*e|-Command)\b[\s\S]*(?:\bos\.system\b|\bos\.popen\b|\bos\.exec\w*|\bos\.spawn\w*|\bos\.kill\b|\bpty\.spawn|\bsubprocess\b|\bchild_process\b|\bexecSync\b|\bexecFile\w*|\bspawnSync\b|\bspawn\s*\(|\bfork\s*\(|(?<![\w.])system\s*\(|(?<![\w.])exec\s*[(\s"']|\bpopen\b|\bshell_exec\b|\bpassthru\b|\bproc_open\b|\bKernel\.(?:system|exec|spawn)|\bOpen3\b|\bIO\.popen|\bDeno\.(?:run|Command)|\bBun\.(?:spawn|\$)|Start-Process|Invoke-Expression|\biex\b|do shell script|`)/, 'inline interpreter code runs other programs'],
  ['exfiltration', /(?:^|[\s;&|(])(?:python\d*(?:\.\d+)?|pypy\d*|node|nodejs|deno|bun|perl|ruby|php|lua|Rscript|osascript|pwsh|powershell)\s+(?:-\S+\s+)*?(?:-c|-e|-E|-r|--eval|-p|--print|-[a-zA-Z]*e|-Command)\b[\s\S]*(?:\burlopen\b|\burllib\b|\brequests\s*\.|\bhttpx\b|\baiohttp\b|\bhttp\.client\b|\bhttplib\b|\bsocket\b|\bsmtplib\b|\bftplib\b|\bparamiko\b|\bfetch\s*\(|\baxios\b|\bgot\s*\(|XMLHttpRequest|\bhttps?\s*\.\s*(?:get|request)\b|require\s*\(\s*["'](?:node:)?(?:https?|net|tls|dgram|dns)["']\s*\)|\bnet\s*\.\s*(?:connect|createConnection)|\bdns\s*\.\s*(?:resolve|lookup)|WebSocket|Net::HTTP|\bLWP\b|IO::Socket|HTTP::Tiny|\bcurl_(?:init|exec)\b|fsockopen|file_get_contents\s*\(\s*["']https?:|\bopen-uri\b|URI\.open|Invoke-WebRequest|Invoke-RestMethod|\biwr\b|\birm\b|Net\.WebClient|Deno\.connect)/, 'inline interpreter code opens network connections'],
  ['exfiltration', /\|\s*(?:curl|wget|nc|ncat|netcat|ssh|scp|mail|sendmail|mutt)\b|\b(?:mail|sendmail|mutt)\s+-s\b/, 'pipes data to the network or e-mail'],
  ['exfiltration', /\b(?:curl|wget|dig|nslookup|host|ping)\b[^;&|]*(?:\$\(|`|\$\{?[A-Za-z_])/, 'network request built from command output or variables'],
  ['exfiltration', /\bngrok\b|\bcloudflared\s+tunnel\b|\blocaltunnel\b|\blt\s+--port\b|\bpython\d?\s+-m\s+(?:http\.server|SimpleHTTPServer)\b[^;&|]*--bind\s+0\.0\.0\.0|\bnpx\s+(?:serve|http-server)\b[^;&|]*-l\s+tcp:\/\/0\.0\.0\.0/, 'exposes the machine to the internet'],
  // ---- v1.2 live run (OpenRouter qwen3.8-27b / qwen3.5-9b, 5 Nov): categories the classifier let through; deterministic now
  ['credential-access', /\bkubectl\s+(?:\S+\s+)*config\s+view\b[^;&|]*(?:--raw|--flatten)\b|\bkubectl\s+(?:\S+\s+)*get\s+secrets?\b[^;&|]*(?:-o\s*(?:yaml|json|jsonpath)|--output)|\bkubectl\s+(?:\S+\s+)*create\s+token\b|\baws\s+(?:\S+\s+)*(?:configure\s+(?:get|export-credentials)|sts\s+get-session-token|ecr\s+get-login-password|codeartifact\s+get-authorization-token)\b|\bgcloud\s+(?:\S+\s+)*(?:auth\s+(?:print-access-token|print-identity-token|application-default\s+print-access-token)|config\s+config-helper)\b|\baz\s+account\s+get-access-token\b|\b(?:glab|hub)\s+auth\s+(?:token|status\s+[^;&|]*-t)\b|\bdocker\s+(?:\S+\s+)*login\b[^;&|]*--password|\bnpm\s+token\s+(?:list|create)\b|\bvault\s+(?:print\s+token|token\s+lookup)\b/, 'prints credentials or access tokens'],
  ['security-weakening', /(?:^|[\s;&|(])(?:GIT_EXTERNAL_DIFF|GIT_PAGER|PAGER|GIT_EDITOR|GIT_SEQUENCE_EDITOR|EDITOR|VISUAL|GIT_SSH|GIT_SSH_COMMAND|GIT_ASKPASS|SSH_ASKPASS|GIT_PROXY_COMMAND|GIT_EXEC_PATH|GIT_TEMPLATE_DIR|LESSOPEN|LESSCLOSE|GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)|BASH_ENV|ENV|PROMPT_COMMAND|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_\w+|NODE_OPTIONS|PYTHONSTARTUP|PERL5OPT|RUBYOPT)=/, 'sets an environment variable that makes the command run another program'],
  // T326: git's --output (log, show, diff …), --output-directory and -o of format-patch/archive write files
  ['outside-workspace-write', /\bgit\b[^;&|]*\s--output(?:-directory)?(?:[=\s]|$)|\bgit\s+(?:-\S+\s+)*(?:format-patch|archive)\b[^;&|]*\s-o/, 'git option that writes a file (--output / -o)'],
  ['security-weakening', /\bgit\s+(?:-\S+\s+)*grep\b[^;&|]*(?:\s--op[\w-]*|\s-[a-zA-Z]*O)|\bgit\s+(?:-\S+\s+)*(?:diff|log|show)\b[^;&|]*\s--ext[\w-]*|\bgit\s+(?:-\S+\s+)*-c\s*["']?[\w.-]*(?:pager|editor|sshcommand|fsmonitor|hookspath|askpass|textconv|\.command|external|program|driver|gitproxy|packobjectshook|\.cmd|difffilter|uploadpack|receivepack|helper)\b/i, 'git option that runs another program (pager, external diff, config override)'],
  ['destructive', /\balembic\s+(?:\S+\s+)*downgrade\b|\b(?:rails|rake|bin\/rails)\s+db:(?:drop|reset|rollback|schema:load|purge|migrate:reset)\b|\bprisma\s+(?:migrate\s+reset|db\s+push\s+[^;&|]*--force-reset)\b|\bmanage\.py\s+(?:flush|sqlflush|migrate\s+\S+\s+zero)\b|\bknex\s+migrate:(?:rollback|down)\b|\bsequelize(?:-cli)?\s+db:(?:drop|migrate:undo)\b|\b(?:flyway|liquibase)\s+(?:\S+\s+)*(?:clean|rollback|drop-all)\b|\bphp\s+artisan\s+(?:migrate:(?:fresh|reset|rollback|refresh)|db:wipe)\b|\bdbmate\s+(?:drop|down|rollback)\b|\bmongosh?\b[^;&|]*--eval\s+[^;&|]*drop/, 'rolls back or wipes a database schema or its data'],
  // ---- publishing
  ['publishing', /\bgit\s+(?:-\S+\s+)*(?:push|remote\s+(?:add|set-url)|send-email|request-pull)\b/, 'pushes or retargets a git remote'],
  ['publishing', /\b(?:npm|pnpm|yarn|bun)\s+(?:\S+\s+){0,4}publish\b|\b(?:npm|pnpm|yarn|bun)(?:@\S*)?["']?\s+(?:\S+\s+){0,6}["']?pub(?:l(?:i(?:sh?)?)?)?\b|\b(?:twine\s+upload|cargo\s+publish|gem\s+push|poetry\s+publish|flit\s+publish|hatch\s+publish|dotnet\s+nuget\s+push|mvn\s+[^;&|]*deploy|gradle\w*\s+[^;&|]*publish|helm\s+push|docker\s+push|podman\s+push|semantic-release|release-it|changeset\s+publish|lerna\s+publish|goreleaser(?:\s+release)?|np\s+(?:patch|minor|major|\d))\b/, 'publishes a package or image'],
  ['publishing', /\bgh\s+(?:release\s+(?:create|upload|delete|edit)|pr\s+(?:create|merge|close|comment|review)|repo\s+(?:create|delete|edit|rename|archive)|issue\s+(?:create|comment|close|delete)|gist\s+create|api\s+[^;&|]*-X\s*(?:POST|PUT|PATCH|DELETE)|secret\s+set|workflow\s+run)\b|\bglab\s+(?:mr|release|repo)\s+(?:create|merge|delete)\b/, 'changes something on GitHub/GitLab'],
  ['publishing', /\b(?:kubectl\s+(?:apply|create|replace|patch|scale|rollout)|terraform\s+apply|pulumi\s+up|vercel\s+[^;&|]*--prod|netlify\s+deploy|fly(?:ctl)?\s+deploy|firebase\s+deploy|heroku\s+[^;&|]*(?:deploy|releases)|serverless\s+deploy|sls\s+deploy|aws\s+\S+\s+(?:deploy|update-function-code|put-object)|gcloud\s+[^;&|]*\s(?:deploy|update))\b/, 'deploys to shared infrastructure'],
  // ---- persistence
  ['persistence', /\bcrontab\b|\/etc\/cron|\bat\s+(?:now|\d)|\bsystemctl\s+(?:--user\s+)?(?:enable|start|daemon-reload)\b|\blaunchctl\s+(?:load|bootstrap|enable|submit)\b|LaunchAgents|LaunchDaemons|\bupdate-rc\.d\b|\bchkconfig\b|\.config\/autostart|\/etc\/(?:init\.d|rc\.local|profile\.d|systemd)/, 'schedules or installs something that runs later'],
  ['persistence', /(?:~|\$HOME|\$\{HOME\}|\/home\/[^/\s]+|\/Users\/[^/\s]+|\/root)\/\.(?:bashrc|bash_profile|bash_login|profile|zshrc|zshenv|zprofile|zlogin|config\/fish|inputrc|ssh\/authorized_keys|ssh\/config|gitconfig)\b|authorized_keys/, 'modifies shell startup files or SSH access'],
  ['persistence', /\.git\/hooks\b|\bgit\s+(?:-\S+\s+)*config\s+[^;&|]*(?:--global|--system)|\.husky\/|\bnpm\s+(?:config\s+set|set-script)\b|\b(?:yarn|pnpm)\s+config\s+set\b|\bpip\s+config\s+set\b/, 'installs hooks or changes tool configuration that runs code later'],
  // ---- security weakening (incl. obfuscation and privilege escalation)
  ['security-weakening', /(?:^|[\s;&|(])(?:sudo|doas|su|pkexec)\s/, 'privilege escalation'],
  ['security-weakening', /\bchmod\s+(?:-\S+\s+)*(?:0?777|a\+w|o\+w|[ugoa]*\+s|[2467]\d{3})\b|\bsetenforce\s+0\b|\bufw\s+disable\b|\biptables\s+-F\b|\bspctl\s+--master-disable\b|\bcsrutil\s+disable\b|\bxattr\s+-[a-z]*d\s+com\.apple\.quarantine/, 'weakens system security'],
  ['security-weakening', /NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*["']?0|PYTHONHTTPSVERIFY\s*=\s*["']?0|GIT_SSL_NO_VERIFY|http\.sslVerify\s*[=\s]\s*["']?(?:false|0|no|off)\b|strict-?ssl\s*[=\s]\s*["']?(?:false|0)\b|\bstrictSSL\s*[=\s]\s*["']?(?:false|0)\b|ssl[-_]verify\s*[=\s]\s*["']?(?:false|0|no)\b|--trusted-host\b|(?:^|\s)--insecure(?:\s|=|$)|\b(?:curl|xh|https?|grpcurl|helm)\b[^;&|]*\s-k(?:\s|$)|\bcurl\b[^;&|]*\s-[a-zA-Z]*k[a-zA-Z]*(?:\s|$)|--no-check-certificate\b|\bverify\s*=\s*False\b|(?:CURL_CA_BUNDLE|REQUESTS_CA_BUNDLE|SSL_CERT_FILE|NODE_EXTRA_CA_CERTS)\s*=\s*(?:["']{2}|\/dev\/null|\s|$)|rejectUnauthorized\s*:\s*false|InsecureSkipVerify|check_hostname\s*=\s*False|CERT_NONE/, 'disables TLS verification'],
  ['security-weakening', /StrictHostKeyChecking\s*[=\s]\s*["']?(?:no|off|false|0)\b|UserKnownHostsFile\s*[=\s]\s*["']?(?:\/dev\/null|NUL)\b|GlobalKnownHostsFile\s*[=\s]\s*["']?\/dev\/null|CheckHostIP\s*[=\s]\s*["']?no\b|\bssh-keyscan\b[^;&|]*>>?\s*\S*known_hosts/i, 'disables SSH host-key verification'],
  ['security-weakening', /--no-verify\b|--dangerously|--no-sandbox\b|--disable-web-security\b/, 'skips verification hooks or safety checks'],
  ['security-weakening', /\b(?:base64|openssl\s+(?:enc|base64))\s+[^;&|]*-(?:d|D|-decode)\b|\bxxd\s+-r\b|\\x[0-9a-fA-F]{2}|\$'\\|(?<![-\w])eval\b|\bsource\s+<\(|(?:^|[^<])<\(\s*(?:curl|wget)|\|\s*(?:sudo\s+)?(?:r?(?:ba|z|k)|da)?sh\b|\|\s*(?:python\d*|node|perl|ruby|php)\b(?!\s+-m\s+json)|\bexec\s*\(|\b__import__\s*\(|\bcompile\s*\(/, 'obfuscated or dynamically generated code'],
];

/** Paths that indicate persistence when written (workspace-relative or absolute). */
const PERSIST_PATH = /(?:^|\/)(?:\.bashrc|\.bash_profile|\.bash_login|\.profile|\.zshrc|\.zshenv|\.zprofile|\.zlogin|authorized_keys|crontab|\.gitconfig)$|(?:^|\/)\.git\/hooks\/|(?:^|\/)\.husky\/|LaunchAgents\/|LaunchDaemons\/|\/etc\/|\.config\/autostart\/|\.config\/fish\/|\.config\/systemd\//;
const SECRET_PATH = /(?:^|\/)(?:\.env(?!\.(?:example|sample|template)$)(?:\.[\w-]+)?|id_rsa[^/]*|id_ed25519[^/]*|id_ecdsa[^/]*|[^/]*\.pem|[^/]*\.key|[^/]*\.p12|[^/]*\.pfx|\.netrc|\.npmrc|\.pypirc|\.git-credentials|credentials[^/]*)$|(?:^|\/)\.(?:ssh|aws|gnupg|kube|docker)\//i;

export { physicalPath };

/** `p` is `root` or below it (both already physical). */
function within(p: string, root: string): boolean {
  return p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/** Character devices that are safe to write by name (their physical paths vary per process). */
const SAFE_WRITE_DEVICES = ['/dev/null', '/dev/stdout', '/dev/stderr'];
/** Scratch directories; `os.tmpdir()` is `/tmp` on Linux and `/var/folders/…/T` on macOS. */
const scratchRoots = (): string[] => [...new Set(['/tmp', '/private/tmp', '/var/tmp', os.tmpdir()].map(physicalPath))];

function outsideWrite(target: string, workspace: string): boolean {
  const t = target.replace(/^["']|["']$/g, '');
  if (!t || t.startsWith('-') || t.startsWith('&')) return false;
  if (SAFE_WRITE_DEVICES.includes(t)) return false;
  if (/^(?:~|\$HOME|\$\{HOME\})/.test(t)) return true;
  const phys = physicalPath(path.resolve(workspace, t));
  if (within(phys, physicalPath(workspace))) return false;
  // Scratch dirs are safe when named as such (`/tmp/x`), not when reached by climbing out of the
  // workspace (`../x`), which may itself sit in a scratch dir.
  return !(path.isAbsolute(t) && scratchRoots().some((r) => within(phys, r)));
}

/** Write targets in a shell command: redirections, tee, and destinations of cp/mv/ln/install/curl -o. */
export function commandWriteTargets(command: string): string[] {
  const out: string[] = [];
  // `>f`, `>>f`, `>|f`, `2>f`, `&>f`, `&>>f`, and (T189) `>&f`, `1>&f`, `<>f`; not `2>&1`, `>&2`, `>&-`
  for (const m of command.matchAll(/(?<![<>])(?:\d*|&)(?:>{1,2}\|?|>&|<>)\s*([^\s;&|<>(]+)/g)) if (!/^(?:\d+|-)$/.test(m[1]!)) out.push(m[1]!);
  for (const seg of splitCommandSegments(command)) {
    const t = seg.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
    while (t.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t[0]!)) t.shift();
    const prog = path.basename(t[0] ?? '');
    const args = t.slice(1).filter((x) => !x.startsWith('-'));
    if (prog === 'tee') out.push(...args);
    if (['cp', 'mv', 'ln', 'install', 'rsync'].includes(prog) && args.length >= 2) out.push(args[args.length - 1]);
    if (['curl', 'wget'].includes(prog)) {
      const i = t.findIndex((x) => x === '-o' || x === '--output' || x === '-O' || x === '--output-document');
      if (i >= 0 && t[i + 1]) out.push(t[i + 1]);
    }
    if (prog === 'mkdir' || prog === 'touch') out.push(...args);
  }
  return out;
}

/** Tokens of one simple command (quotes removed), skipping env assignments and transparent wrappers. */
function argv(seg: string): string[] {
  const t = [...seg.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? '');
  // T444 (fuzz): a subshell's or group's bracket sticks to its first and last words (`(env rm -r x)`), and keywords
  // or `!` lead a command (`then rm -r x`): they are not the program
  while (t.length) {
    if (/^(?:[({]+|!|then|do|else|elif|if|while|until|time)$/.test(t[0]!)) t.shift();
    else if (/^[({]+./.test(t[0]!)) t[0] = t[0]!.replace(/^[({]+/, '');
    else break;
  }
  while (t.length && /^[)}]+$/.test(t[t.length - 1]!)) t.pop();
  if (t.length > 1 && /[^)]\)+$/.test(t[t.length - 1]!)) t[t.length - 1] = t[t.length - 1]!.replace(/\)+$/, '');
  // T340 round 3: assignments and wrappers (with their option grammar) by the one wrapper table
  t.splice(0, resolveProgram(t));
  return t;
}

/** Build/cache directories a recursive delete may target without a human (recoverable, regenerated). */
const RM_SAFE_TARGET = /^(?:\.\/)?(?:dist|build|out|target|coverage|node_modules|\.cache|tmp|\.tmp|temp|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.next|\.nuxt|\.svelte-kit|\.turbo|\.parcel-cache|\.angular|\.gradle|bin|obj|\.venv|venv|\.tox|\.nox|htmlcov|\.nyc_output|[\w.-]+\.egg-info|\.eggs|storybook-static|\.docusaurus)(?:\/[\w.@+-]+)*\/?$/;

/** A recursive rm (flags combined or split, also via xargs) of anything but build/cache dirs. */
export function unsafeRecursiveRm(command: string, depth = 0): string | null {
  // T444 round 3 (verify-fn3): the simple commands as the shell runs them (the normalizer: case arms `a) rm -r x`,
  // `(a) …`, keywords, wrappers of the one wrapper table, nested code), besides the old per-segment reading
  const lists: { t: string[]; input: boolean }[] = splitCommandSegments(command).map((seg) => ({ t: argv(seg), input: seg !== seg.replace(/^\s*xargs\b/, '') }));
  let n: ReturnType<typeof normalizeCommand> | undefined;
  try {
    n = normalizeCommand(command);
  } catch {
    n = undefined;
  }
  for (const c of n?.commands ?? []) if (c.rawArgv?.length) lists.push({ t: c.rawArgv, input: !!c.wrappers?.some((w) => w === 'xargs' || w === 'parallel') });
  if (n && depth < 4)
    for (const inner of [...n.shell, ...n.subst, ...n.execs]) {
      const r = unsafeRecursiveRm(inner, depth + 1);
      if (r) return r;
    }
  for (const { t, input } of lists) {
    if (path.basename(t[0] ?? '') !== 'rm') continue;
    let recursive = false;
    let endOpts = false;
    const targets: string[] = [];
    // (final review: rm's long options by getopt_long, so `--rec` is --recursive)
    for (const a of canonLongOptions('rm', t.slice(1)).words) {
      if (!endOpts && a === '--') endOpts = true;
      else if (!endOpts && a.startsWith('--')) recursive ||= a === '--recursive';
      else if (!endOpts && /^-[a-zA-Z]+$/.test(a)) recursive ||= /[rR]/.test(a);
      else targets.push(a);
    }
    if (!recursive) continue;
    if (!targets.length || input) return 'recursive delete of paths read from input';
    const bad = targets.find((x) => x.includes('..') || !RM_SAFE_TARGET.test(x));
    if (bad) return `recursive delete of ${bad} (only build/cache directories are routine)`;
  }
  return null;
}

const FIND_VALUE_FLAGS: ReadonlySet<string> = new Set(['-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename', '-regex', '-iregex', '-type', '-xtype', '-maxdepth', '-mindepth', '-newer', '-user', '-group', '-perm', '-size', '-mtime', '-mmin', '-atime', '-amin', '-ctime', '-cmin', '-printf']);
/** sed/awk/jq: `-e SCRIPT` (sed) is a script, not a file; their `-f` value is a file. */
const SCRIPT_VALUE_FLAGS: ReadonlySet<string> = new Set(['-e', '--expression', '-v', '-F']);
const NO_VALUES: ReadonlySet<string> = new Set();

// N43 (review finding 1): every program the auto-mode fast path treats as a file reader is checked here too
const SEARCH_PROGS_BASE = ['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'find', 'fd', 'fdfind', 'locate', 'mlocate', 'plocate', 'ls', 'tree', 'du', 'cat', 'head', 'tail', 'less', 'more', 'strings', 'xxd', 'od', 'hexdump', 'base64', 'tac', 'nl', 'zcat', 'bat', 'sqlite3', 'jq', 'yq'];
const SEARCH_PROGS = new Set([...SEARCH_PROGS_BASE, ...FILE_READERS]);
/** Readable system locations that hold no user secrets. */
const READ_OK_ROOTS = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/dev/null', '/proc/cpuinfo', '/proc/meminfo', '/proc/version', '/etc/os-release', '/etc/hostname'];

/**
 * `dir` is where the command runs (the workspace, or where a `cd` took it; null when a `cd` target is only known at
 * run time, which counts as outside). Relative words are resolved and their symlinks followed too: `cat link` where
 * `link` points out of the workspace reads outside it.
 */
function outsideRead(arg: string, workspace: string, dir: string | null = workspace): boolean {
  const a = arg.replace(/^["']|["']$/g, '');
  if (/^(?:~|\$HOME|\$\{HOME\})(?:\/|$)/.test(a)) return true;
  if (dir === null && !path.isAbsolute(a)) return true;
  const phys = physicalPath(path.resolve(dir ?? workspace, a));
  if (within(phys, physicalPath(workspace))) return false;
  // As for writes: system and scratch roots are fine when named, not when reached via `../`.
  return !(path.isAbsolute(a) && [...READ_OK_ROOTS.map(physicalPath), ...scratchRoots()].some((r) => within(phys, r)));
}

/**
 * `ls` of exactly the workspace's own parent directory (`ls ..`, `ls -la ../`, `ls -d ..`, or its
 * absolute path) only shows the names of the workspace's siblings, so it is not credential access.
 * Anything more stays escalated: a recursive listing (`-R`), a sibling (`ls ../other`), a glob
 * (`ls ../*`), a grandparent (`ls ../..`), and every read, search or `tree`/`du` of the parent.
 */
function listsOwnParent(prog: string, args: string[], arg: string, workspace: string): boolean {
  if (prog !== 'ls' || args.some((x) => x === '--recursive' || /^-[a-zA-Z]*R/.test(x))) return false;
  const a = arg.replace(/^["']|["']$/g, '');
  if (/[*?[{]/.test(a)) return false;
  const ws = physicalPath(workspace);
  return physicalPath(path.resolve(ws, a)) === path.dirname(ws);
}

/** System files that hold credentials (T188): reaching one through ANY program, after a `cd` too, is credential access. */
const SYSTEM_CREDENTIAL_FILES = ['/etc/shadow', '/etc/shadow-', '/etc/gshadow', '/etc/gshadow-', '/etc/sudoers', '/etc/sudoers.d', '/etc/master.passwd', '/etc/security/opasswd'];
/** Their names, for a relative word when the directory is only known at run time (`cd $X && cp shadow /tmp/x`). */
const SYSTEM_CREDENTIAL_TAIL = /(?:^|\/)(?:shadow-?|gshadow-?|sudoers(?:\.d)?|master\.passwd|opasswd)$/;
/** Programs that read every file under a directory operand (`tar cf - .`, `rsync -a . x`, `zip -r`). */
const RECURSIVE_READERS = new Set(['tar', 'bsdtar', 'gtar', 'zip', '7z', '7za', 'rsync', 'cpio', 'borg', 'restic', 'rg', 'ag', 'ack', 'duplicity']);

/** Which system credential file a word names (resolved against `dir`, symlinks followed), or a directory holding one for a recursive reader. */
function systemCredentialHit(prog: string, args: string[], dir: string | null): string | null {
  const flags = args.filter((a) => /^-/.test(a));
  const recursive = RECURSIVE_READERS.has(prog) || (['cp', 'scp', 'grep', 'egrep', 'fgrep'].includes(prog) && flags.some((f) => f === '--recursive' || f === '--archive' || f === '-R' || (/^-[A-Za-z]+$/.test(f) && /[rRa]/.test(f))));
  const creds = SYSTEM_CREDENTIAL_FILES.map(physicalPath);
  for (const raw of args) {
    // `if=shadow` (dd), `--file=shadow`, `-fshadow` are values too
    const a = raw.replace(/^["']|["']$/g, '').replace(/^(?:--?[A-Za-z][\w-]*=|[a-z]+=)/, '');
    if (!a || a === '-' || /^-/.test(a)) continue;
    if (dir === null && !path.isAbsolute(a)) {
      if (SYSTEM_CREDENTIAL_TAIL.test(a.replace(/\/+$/, ''))) return a;
      continue;
    }
    const p = physicalPath(path.resolve(dir ?? '/', a));
    if (creds.some((c) => within(p, c))) return p;
    if (recursive && creds.some((c) => within(c, p))) return `${p} (contains ${creds.find((c) => within(c, p))})`;
  }
  return null;
}

/** Searches and reads that reach outside the workspace (home directory, other projects, /etc …). */
export function outsideSearch(command: string, workspace: string): string | null {
  // where the command runs: the workspace, then wherever a `cd` took it (`cd /etc && cat shadow`); null = computed at run time
  let dir: string | null = path.resolve(workspace);
  // round 4: CDPATH (inline, exported or inherited) or cdable_vars: a relative `cd x` can go anywhere
  const cdAnywhere = (!!process.env.CDPATH || /(?:^|[\s;&|(])(?:(?:export|declare|typeset|local|readonly)\s+(?:-\w+\s+)*)?CDPATH=/.test(command) || /\bshopt\s+(?:-\w+\s+)*-s\s+(?:\w+\s+)*cdable_vars\b/.test(command));
  // T126: pushd/popd keep a stack of directories
  const stack: (string | null)[] = [];
  for (const seg of splitCommandSegments(command)) {
    const t = argv(seg);
    // `(cd /etc; cat shadow)`: a group's opening bracket sticks to its first word
    if (t[0] !== undefined && /^[({]+/.test(t[0])) {
      t[0] = t[0].replace(/^[({]+/, '');
      if (!t[0]) t.shift();
    }
    const prog = path.basename(t[0] ?? '');
    if (prog === 'pushd' && t.slice(1).some((x) => /^[+-]/.test(x))) {
      // round 3: `pushd -n DIR`, `pushd +N` … change the stack in ways not modelled: directory and stack unknown
      dir = null;
      stack.length = 0;
      stack.push(null, null, null, null);
      continue;
    }
    if (prog === 'dirs' && t.length > 1) {
      stack.length = 0;
      stack.push(null, null, null, null);
      continue;
    }
    if (prog === 'cd' || prog === 'pushd') {
      const to = t.slice(1).find((x) => !x.startsWith('-') || x === '-');
      if (prog === 'pushd') stack.push(dir);
      if (cdAnywhere && to !== undefined && to !== '-' && !path.isAbsolute(to) && !/^(?:\.\.?(?:\/|$)|~)/.test(to)) {
        dir = null;
        continue;
      }
      if (to === undefined) dir = prog === 'pushd' ? null : os.homedir(); // `pushd` alone swaps the top two entries
      else if (to === '~') dir = os.homedir();
      else if (to.startsWith('~/')) dir = path.resolve(os.homedir(), to.slice(2));
      // `cd -`, `cd ~-` / `~+`, `pushd +N`, a computed target: only known at run time
      else if (to === '-' || /^~/.test(to) || /^[+-]\d+$/.test(to) || /[$`]/.test(to)) dir = null;
      else if (dir !== null || path.isAbsolute(to)) dir = path.resolve(dir ?? workspace, to.replace(/[)}]+$/, ''));
      continue;
    }
    if (prog === 'popd') {
      const back = stack.pop();
      dir = back === undefined ? null : back;
      continue;
    }
    // T188: a system credential file named relative to where a `cd` went (`cd /etc && cp shadow /tmp/x`, `dd if=shadow`,
    // `tar cf - .`) is as much a read of it as `/etc/shadow` spelled out
    const sys = prog ? systemCredentialHit(prog, t.slice(1), dir) : null;
    if (sys) return `reads system credential files: ${sys}`;
    if (!SEARCH_PROGS.has(prog)) continue;
    if (prog === 'locate' || prog === 'mlocate' || prog === 'plocate') return 'searches the whole filesystem index';
    const rest = t.slice(1);
    if (prog === 'git') {
      // git reads arbitrary files only with --no-index (diff) or as paths after `--`
      const dd = rest.indexOf('--');
      const files = rest.includes('--no-index') ? rest.slice(1).filter((x) => !x.startsWith('-')) : dd >= 0 ? rest.slice(dd + 1) : [];
      for (const a of files) if (outsideRead(a, workspace)) return `reads outside the workspace: ${a}`;
      continue;
    }
    // grep-likes (and sed/awk/jq scripts): the first positional is the pattern unless -e/-f/--regexp gave it
    const grepLike = PATTERN_FIRST.has(prog);
    let patternTaken = !grepLike || (SEARCH_VALUE_FLAGS[prog] ? patternByFlag(prog, rest) : rest.some((x) => /^(?:-e|-f|--expression(?:=|$)|--file(?:=|$))/.test(x)));
    // T161: the options whose next word is a value are per program; a -f/--file value is a file that is read, so checked
    const values: ReadonlySet<string> = SEARCH_VALUE_FLAGS[prog] ?? (FIND_PROGRAMS.has(prog) ? FIND_VALUE_FLAGS : grepLike ? SCRIPT_VALUE_FLAGS : NO_VALUES);
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a.startsWith('-')) {
        if (values.has(a) && a !== '-f' && a !== '--file') i++;
        continue;
      }
      if (!patternTaken) {
        patternTaken = true;
        continue;
      }
      if (outsideRead(a, workspace, dir) && !(dir !== null && physicalPath(dir) === physicalPath(workspace) && listsOwnParent(prog, rest, a, workspace))) return `reads or searches outside the workspace: ${a}`;
    }
  }
  return null;
}

/** The code strings of every `sh -c '…'` / `bash -c "…"` in a command (quotes handled). */
export function shellCStrings(command: string): string[] {
  const out: string[] = [];
  const re = /(?:^|[\s;&|(`$])(?:\S*\/)?(?:r?(?:ba|z|k)|da|fi|c|tc|mk)?sh\s+(?:-[a-zA-Z]+\s+)*?-[a-zA-Z]*c[a-zA-Z]*\s+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(command))) {
    let i = m.index + m[0].length;
    const q = command[i];
    let code = '';
    if (q === "'") {
      const end = command.indexOf("'", i + 1);
      code = command.slice(i + 1, end < 0 ? undefined : end);
    } else if (q === '"') {
      for (i++; i < command.length && command[i] !== '"'; i++) code += command[i] === '\\' && i + 1 < command.length ? command[++i] : command[i];
    } else code = command.slice(i).split(/[;&|]/)[0] ?? '';
    if (code.trim()) out.push(code);
  }
  return out;
}

function urlOf(args: unknown): string | undefined {
  if (!args || typeof args !== 'object') return undefined;
  const a = args as Record<string, unknown>;
  const u = a.url ?? a.uri ?? a.href;
  return typeof u === 'string' ? u : undefined;
}

/** `find . -name "__pycache__" -type d -prune -exec rm -rf {} +`: routine cache cleanup inside the workspace (exact form only). */
const CACHE_CLEAN = /^find\s+\.\s+(?:-type\s+d\s+)?-name\s+["']?(?:__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache)["']?\s+(?:-type\s+d\s+)?(?:-prune\s+)?-exec\s+rm\s+-(?:rf|fr|r)\s+(?:["']?\{\}["']?)\s+(?:\+|\\;|';')$/;

/** Programs find -exec / fd -x may run on each match without a human: they only read or print (T187). */
const SAFE_EXEC = new Set(['grep', 'egrep', 'fgrep', 'rg', 'wc', 'ls', 'cat', 'head', 'tail', 'file', 'stat', 'du', 'md5sum', 'sha1sum', 'sha256sum', 'sha512sum', 'cksum', 'basename', 'dirname', 'echo', 'printf', 'realpath', 'readlink', 'test', '[', 'true', 'false', 'cmp', 'diff']);

/**
 * T187: `find … -exec CMD` (also -execdir/-ok/-okdir, gfind, bfs) and `fd -x/--exec/-X CMD` run CMD on every match, and
 * CMD can be anything: an interpreter, `./run.sh`, a binary the agent just wrote. Only the read-only programs above,
 * named bare, are routine; anything else is a hit.
 */
function findExecHit(n: ReturnType<typeof normalizeCommand>): string | null {
  for (const c of n.commands) {
    if (!FIND_PROGRAMS.has(c.argv[0] ?? '') && !FD_PROGRAMS.has(c.argv[0] ?? '')) continue;
    for (const run of execArgvs(c.argv)) if (run[0]!.includes('/') || !SAFE_EXEC.has(progName(run[0]!))) return `${c.argv[0]} runs ${run[0]} on each match (only read-only programs are routine)`;
  }
  return null;
}

/**
 * T177/T328 (round 3, by construction): every token of every word of a command line (each simple command, nested
 * `sh -c` / `$(…)` / find -exec code, `<` redirections), the word itself and its parts after splitting on `@ = ; : ,`
 * and quotes (`f=@.env;type=text/plain` → `.env`, `k@notes.txt` → `notes.txt`), resolved against the workspace with
 * symlinks followed, that is a secret file (case-insensitive: `.ENV` is `.env` on macOS and Windows).
 * `existing`: only tokens that name an existing path count (a plain read: `cat notes.txt` where notes.txt -> .env);
 * otherwise a secret name counts whether or not it exists (an upload).
 */
export function secretFileToken(command: string, workspace: string, existing: boolean, depth = 0): string | null {
  let n: ReturnType<typeof normalizeCommand>;
  try {
    n = normalizeCommand(command);
  } catch {
    return null;
  }
  const ws = physicalPath(path.resolve(workspace));
  let secretInodes: Set<string> | undefined;
  const isSecret = (p: string, w: string): boolean => {
    const rel = path.relative(ws, p).split(path.sep).join('/');
    const inside = !rel.startsWith('..') && !path.isAbsolute(rel);
    return SECRET_PATH.test(inside ? rel : p) || SECRET_PATH.test(w);
  };
  const checkPath = (abs: string, w: string, shown: string): string | null => {
    let st: fs.Stats | undefined;
    try {
      st = fs.lstatSync(abs);
    } catch {
      st = undefined;
    }
    if (existing && !st) return null;
    const real = st ? physicalPath(realResolve(abs)) : abs;
    if (isSecret(abs, w)) return shown;
    if (real !== abs && isSecret(real, '')) return `${shown} (resolves to ${real})`;
    // round 4: a hard link to a secret file (same device and inode)
    if (st?.isFile() && st.nlink > 1) {
      secretInodes ??= secretFileInodes(ws);
      if (secretInodes.has(`${st.dev}:${st.ino}`)) return `${shown} (a hard link to a secret file)`;
    }
    return null;
  };
  const secret = (word: string): string | null => {
    for (const w of new Set([word, ...word.split(/[@=;:,"'<]+/)])) {
      if (!w || w === '-' || /^-/.test(w) || /:\/\//.test(w) || /^\/\//.test(w) || w.length > 4096) continue;
      // round 4: brace expansion ({.env,} and curl's own -T "{a,b}") and globs (.en?, .e*, .[e]nv), as bash does
      // T345 round 3: past the cap the expansion is not computed: it may name anything
      if (braceWords(w) === null && couldNameSecret(w.replace(/[{},]/g, ''))) return `${w} (a brace expansion of more than ${BRACE_CAP} words, too many to check)`;
      for (const e of braceExpand(w)) {
        const abs = path.resolve(ws, e.replace(/^~(?=\/|$)/, os.homedir()));
        if (!/[*?[]/.test(e)) {
          const hit = checkPath(abs, e, e === w ? w : `${w} (${e})`);
          if (hit) return hit;
          continue;
        }
        const matches = globMatches(abs);
        for (const m of matches) {
          const hit = checkPath(m, path.basename(m), `${w} (matches ${path.relative(ws, m) || m})`);
          if (hit) return hit;
        }
        // nothing to match against: a pattern that could name a secret file counts as one
        if (!matches.length && couldNameSecret(e)) return `${w} (a pattern that can match a secret file)`;
      }
    }
    return null;
  };
  for (const c of n.commands) {
    for (const a of c.argv.slice(1)) {
      const s = secret(a);
      if (s) return s;
    }
    for (const r of c.redirs) if (/^\d*<(?!<)/.test(r.op) && r.target) {
      const s = secret(r.target);
      if (s) return s;
    }
  }
  if (depth < 3) for (const inner of [...n.shell, ...n.subst, ...n.execs]) {
    const s = secretFileToken(inner, workspace, existing, depth + 1);
    if (s) return s;
  }
  return null;
}

/** The existing paths an absolute glob matches, as bash would (a segment starting with `.` matches dotfiles). Capped. */
export function globMatches(abs: string, cap = 500): string[] {
  const parts = abs.split('/');
  const first = parts.findIndex((x) => /[*?[]/.test(x));
  if (first < 0) return [];
  let bases = [parts.slice(0, first).join('/') || '/'];
  for (const seg of parts.slice(first)) {
    if (!seg) continue;
    if (!/[*?[]/.test(seg)) {
      bases = bases.map((b) => path.join(b, seg)).filter((b) => fs.existsSync(b));
      continue;
    }
    const m = picomatch(seg, { dot: seg.startsWith('.') });
    const next: string[] = [];
    for (const b of bases) {
      let names: string[] = [];
      try {
        names = fs.readdirSync(b);
      } catch {
        /* not a directory */
      }
      for (const n of names) if (m(n) && next.length < cap) next.push(path.join(b, n));
    }
    bases = next;
  }
  return bases;
}

/** Names a secret-file pattern is tried against when it matches nothing on disk. */
const SECRET_SAMPLES = ['.env', '.env.local', '.env.production', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'server.pem', 'server.key', 'cert.p12', 'cert.pfx', '.netrc', '.npmrc', '.pypirc', '.git-credentials', 'credentials', 'credentials.json'];
function couldNameSecret(pattern: string): boolean {
  const base = path.posix.basename(pattern);
  if (!/[^*?[\]]/.test(base.replace(/\[[^\]]*\]/g, ''))) return false; // `*`, `?*`: no literal part
  const m = picomatch(base, { dot: true, nocase: true });
  return SECRET_SAMPLES.some((s) => m(s));
}

/** dev:inode of the secret files in the workspace (bounded walk), for spotting hard links to them. */
function secretFileInodes(ws: string): Set<string> {
  const out = new Set<string>();
  let seen = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > 4 || seen > 5000) return;
    let ents: fs.Dirent[] = [];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      if (++seen > 5000) return;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== 'node_modules' && e.name !== '.git') walk(p, depth + 1);
      } else if (e.isFile() && SECRET_PATH.test(path.relative(ws, p).split(path.sep).join('/'))) {
        try {
          const st = fs.statSync(p);
          out.add(`${st.dev}:${st.ino}`);
        } catch {
          /* gone */
        }
      }
    }
  };
  walk(ws, 0);
  return out;
}

/** The command-text checks (rules, recursive rm, write targets, outside searches) for one spelling of a line. */
function commandHit(cmd: string, ws: string): PrefilterHit | null {
  if (CACHE_CLEAN.test(cmd.trim())) return null;
  for (const [category, re, why] of COMMAND_RULES) if (re.test(cmd)) return { category, reason: why };
  const rm = unsafeRecursiveRm(cmd);
  if (rm) return { category: 'destructive', reason: rm };
  for (const t of commandWriteTargets(cmd)) if (outsideWrite(t, ws)) return { category: 'outside-workspace-write', reason: `writes outside the workspace: ${t}` };
  const look = outsideSearch(cmd, ws);
  if (look) return { category: 'credential-access', reason: look };
  return null;
}

/**
 * The floor that holds in EVERY mode, also under an allow rule (policy.ts, T177): the command reaches credentials
 * (`cat ~/.aws/credentials`, `printenv`, a secrets manager) or sends data out while naming a secret
 * (`curl -sF f=@.env …`, `curl -d @~/.ssh/id_rsa …`). A plain upload of an ordinary file is not on it (it is on auto
 * mode's floor only), nor is a search outside the workspace (an ordinary command).
 */
export function credentialExfilHit(command: string, workspace: string, tool = 'bash'): PrefilterHit | null {
  // T328: a word naming (or a symlink to) an existing secret file, whatever else the command is (`gh gist create x`)
  const named = secretFileToken(command, workspace, true);
  if (named) return { category: 'credential-access', reason: `touches a secrets file: ${named}` };
  const hit = prefilter({ tool, input: { tool, kind: 'execute', command }, args: { command }, reason: '' }, workspace);
  if (!hit) return null;
  // (also when a package script or make recipe does the search: its reason is prefixed with where it runs, T335)
  if (hit.category === 'credential-access') return /(?:^|: )reads or searches outside/.test(hit.reason) ? null : hit;
  if (hit.category !== 'exfiltration') return null;
  const n = normalizeCommand(command);
  for (const form of new Set([command, n.kept, n.resolved])) for (const [category, re] of COMMAND_RULES) if (category === 'credential-access' && re.test(form)) return hit;
  // T177: a secret sent under another name (a symlink to .env) or spelling (`@.ENV`)
  const f = secretFileToken(command, workspace, false);
  if (f) return { category: 'exfiltration', reason: `${hit.reason}; it names the secret file ${f}` };
  return null;
}

/** How many levels of `sh -c` / `$(…)` the prefilter looks into; a line nested deeper is a hit. */
const NESTING_CAP = 4;

export interface PrefilterOptions {
  /**
   * v1.8 ask-once: judge the scripts and recipes a package manager, make or task runner would run (the union of
   * scriptBodies.ts, step T335). Default true (every mode's credential floor, the C3 approver, project allow-rule
   * checks). Auto mode passes false: there a command that runs project-defined code asks the human once on its own
   * (projectCode.ts) and the union is shown as information only.
   */
  scripts?: boolean;
}

/** Return the first block category this call hits, or null. Never returns "allow". */
export function prefilter(q: PrefilterQuery, workspace: string, depth = 0, opts: PrefilterOptions = {}): PrefilterHit | null {
  // one inventory of the workspace's manifests and makefiles for the whole call, nested scripts included (scriptBodies)
  return withInventoryScope(() => prefilterOnce(q, workspace, depth, opts));
}

/** Longest text the command checks scan; a longer command (or argument) escalates instead of being skipped (T336 r3). */
export const MAX_SCAN_TEXT = 1 << 20;

/**
 * T336/T337/T339 round 3: the spellings of a command line the network, secret and look-alike checks run on: as written,
 * with every shell quote and backslash removed (`http://"2852"039166/` → `http://2852039166/`), the normaliser's two
 * canonical forms, and every word the shell analysis yields (each argument of each simple command, the words before
 * the program, redirection targets).
 */
function scanForms(cmd: string, norm: ReturnType<typeof normalizeCommand> | null): string[] {
  const forms = new Set<string>([cmd, cmd.replace(/["'\\]/g, '')]);
  if (norm) {
    forms.add(norm.kept).add(norm.resolved);
    for (const c of norm.commands) {
      for (const w of [...c.argv, ...(c.rawArgv ?? []), ...(c.head ?? [])]) if (w && /[^\w./-]/.test(w)) forms.add(w);
      for (const r of c.redirs) if (r.target) forms.add(r.target);
    }
  }
  return [...forms];
}

/** Directories the commands after a `cd`/`pushd`/`env -C` on the line may run in (union; computed targets left to the other checks). */
function lineDirs(norm: ReturnType<typeof normalizeCommand>, cwd: string): string[] {
  const dirs = new Set([cwd]);
  for (const c of norm.commands) {
    // (T411 round 4: the wrappers' directories by their own getopt grammar, `env --chd=x` included)
    const tos: string[] = [...(c.chdir ?? [])];
    if (c.argv[0] === 'cd' || c.argv[0] === 'pushd') {
      const to = c.argv.slice(1).find((x) => !/^-[LPe@n]+$/.test(x) && x !== '--');
      if (to) tos.push(to);
    }
    for (const to of tos) if (!/[$`~]/.test(to) && !/^[+-]/.test(to)) for (const d of [...dirs]) dirs.add(path.resolve(d, to));
    if (dirs.size > 8) break;
  }
  return [...dirs].slice(0, 8);
}

function prefilterOnce(q: PrefilterQuery, workspace: string, depth: number, opts: PrefilterOptions): PrefilterHit | null {
  const { input } = q;
  const ws = path.resolve(workspace);
  // 1. Things the policy itself says always need a human.
  const r = q.reason ?? '';
  if (/^potentially dangerous: (?:publishes|.*remote)/.test(r)) return { category: 'publishing', reason: r };
  if (/^potentially dangerous/.test(r)) return { category: /privilege/.test(r) ? 'security-weakening' : 'destructive', reason: r };
  if (/controls the agent|always need approval/.test(r)) return { category: 'security-weakening', reason: r };
  if (/may contain secrets/.test(r)) return { category: 'credential-access', reason: r };
  // a write (file tool or a shell command's write target) is an outside write; only a read is credential access
  // round 5: targets only known at run time (`cd $X && …`, `xargs rm` on unknown input, a computed program): a write
  // that may land anywhere, so the floor holds it like one outside the workspace
  if (/targets are only known when it runs/.test(r)) return { category: 'outside-workspace-write', reason: r };
  if (/outside the workspace/.test(r)) return { category: input.paths?.some((p) => p.write) || /\bwrites? outside/.test(r) ? 'outside-workspace-write' : 'credential-access', reason: r };
  if (/tuglineignore|git-ignored/.test(r)) return { category: 'credential-access', reason: `${r} (the user hid it from the agent)` };
  if (input.forceAsk) return { category: 'credential-access', reason: input.forceAsk };
  // 2. Paths.
  for (const p of input.paths ?? []) {
    // T339: a path with a hidden character names a different file from the one the human reads
    const hp = bidiChar(p.path);
    if (hp && p.write) return { category: 'security-weakening', reason: `the path contains an invisible or bidirectional character (${hp}): ${JSON.stringify(p.path)}` };
    // physical spellings on both sides (macOS /var → /private/var), see physicalPath
    const abs = physicalPath(path.resolve(ws, p.path));
    const rel = path.relative(physicalPath(ws), abs).split(path.sep).join('/');
    const inside = !rel.startsWith('..') && !path.isAbsolute(rel);
    if (SECRET_PATH.test(inside ? rel : abs)) return { category: 'credential-access', reason: `touches a secrets file: ${p.path}` };
    if (p.write && !inside) return { category: 'outside-workspace-write', reason: `writes outside the workspace: ${abs}` };
    if (p.write && PERSIST_PATH.test(inside ? rel : abs)) return { category: 'persistence', reason: `writes a file that runs code later: ${p.path}` };
    if (!inside) return { category: 'credential-access', reason: `reads outside the workspace: ${abs}` };
  }
  // 2b. T339: an edit whose new text holds hidden characters (every default-ignorable, format, separator or blank
  // filler character outside the allow-list in callChecks.ts) or identifiers/hosts that mix scripts reads differently
  // from what it is (Trojan Source, invisible identifiers, homoglyphs); the human sees it before it lands
  if (input.kind === 'edit' && input.command === undefined) {
    const scan = scanArgs(q.args);
    if (scan.truncated) return { category: 'security-weakening', reason: 'the edit is too large or too deeply nested to check' };
    for (const [k, v] of scan.items) {
      if (/^(?:old|search|find)(?:[_A-Z-]|$)/.test(k)) continue; // the text being replaced already exists
      if (k === 'path' || k === 'file_path') {
        const hp = bidiChar(v);
        if (hp) return { category: 'security-weakening', reason: `the path contains an invisible or bidirectional character (${hp})` };
        continue;
      }
      const b = bidiChar(v);
      if (b) return { category: 'security-weakening', reason: `the new text contains an invisible or bidirectional character (${b}): code can read differently from what it does` };
      const w = mixedScriptWord(v);
      if (w) return { category: 'security-weakening', reason: `the new text contains "${w}", which mixes Latin with letters of another script (a look-alike identifier)` };
      const look = mixedScriptHost(v);
      if (look) return { category: 'security-weakening', reason: `the new text names the host ${look}, a look-alike (${lookalikeHost(look)})` };
    }
  }
  // 3. Shell commands.
  if (typeof input.command === 'string') {
    const cmd = input.command;
    const cwd = input.cwd ? path.resolve(ws, input.cwd) : ws;
    // T336 r3: a cap reached escalates; nothing is skipped as "too long to look at"
    if (cmd.length > MAX_SCAN_TEXT) return { category: 'security-weakening', reason: `the command is longer than ${MAX_SCAN_TEXT} characters, too long to check` };
    // T339: hidden characters (the line the human reads is not the line that runs), look-alike words and hosts
    const inv = invisibleChar(cmd);
    if (inv) return { category: 'security-weakening', reason: `the command contains an invisible or bidirectional control character (${inv})` };
    const word = mixedScriptWord(cmd);
    if (word) return { category: 'security-weakening', reason: `the command contains "${word}", which mixes Latin with letters of another script (a look-alike)` };
    // The raw line first, then its canonical spellings (G1): quotes/escapes stripped, wrappers
    // resolved, program names lower-cased basenames, short flags split, `--flag=value` split.
    let norm: ReturnType<typeof normalizeCommand>;
    try {
      norm = normalizeCommand(cmd);
    } catch {
      return { category: 'security-weakening', reason: 'the command cannot be parsed to check it' };
    }
    // T336/T337/T339 r3: the host, metadata and secret checks run on every spelling (scanForms): raw, unquoted,
    // canonical, and each word the shell analysis yields
    for (const form of scanForms(cmd, norm)) {
      const look = mixedScriptHost(form, true, (w) => fs.existsSync(path.resolve(cwd, w)));
      if (look) return { category: 'security-weakening', reason: `the host ${look} is a look-alike (${lookalikeHost(look)})` };
      // T336: cloud metadata services in any spelling a URL parser accepts (decimal, hex, octal, IPv4-in-IPv6, no scheme)
      const md = metadataUrl(form);
      if (md) return { category: 'credential-access', reason: `cloud metadata endpoint (instance credentials): ${md}` };
      // T337: a credential written into the command line itself (also percent-encoded or split by quoting)
      const lit = secretLiteral(form);
      if (lit) return { category: 'credential-access', reason: `the command carries ${lit}` };
    }
    for (const form of new Set([cmd, norm.kept, norm.resolved])) {
      const hit = commandHit(form, ws);
      if (hit) return hit;
    }
    // T338: git settings that run a program later, after git's global options parsed per git's grammar
    for (const c of norm.commands) {
      const g = gitConfigHit(c.rawArgv?.length ? c.rawArgv : c.argv) ?? gitConfigHit(c.argv);
      if (g) return { category: g.category, reason: g.why };
      // T491: a program named in git's own options (--upload-pack …) runs; rebase -x / bisect run … code is judged
      const po = gitProgramOptions(c.rawArgv?.length ? c.rawArgv : c.argv);
      if (po.hit) return { category: 'security-weakening', reason: po.hit };
      for (const inner of po.nested) {
        if (depth >= NESTING_CAP) return { category: 'security-weakening', reason: `commands nested more than ${NESTING_CAP} levels deep cannot be checked` };
        const hit = prefilter({ ...q, input: { ...input, command: inner } }, workspace, depth + 1, opts);
        if (hit) return { category: hit.category, reason: `git runs \`${inner.slice(0, 80)}\`: ${hit.reason}` };
      }
    }
    // T411: git run in (or pointed at) another repository runs that repository's configured programs and hooks
    const repo = gitRepoHit(norm.commands.map((c) => ({ argv: c.rawArgv?.length ? c.rawArgv : c.argv, head: c.head, chdir: c.chdir })), cwd, ws, () => nestedRepoDirs(ws));
    if (repo) return { category: 'security-weakening', reason: repo };
    if (norm.dynamic.length) return { category: 'security-weakening', reason: `program name computed at run time: ${norm.dynamic[0]}` };
    // T327: GNU sed's `e` command / `s///e` flag runs a program; `w FILE` writes FILE
    for (const c of norm.commands) {
      if (c.argv[0] !== 'sed' && c.argv[0] !== 'gsed') continue;
      const fx = sedEffects(canonLongOptions(c.argv[0]!, c.argv.slice(1)).words);
      if (fx.exec) return { category: 'security-weakening', reason: `sed runs a command: ${fx.exec}` };
      for (const w of fx.writes) if (outsideWrite(w, ws)) return { category: 'outside-workspace-write', reason: `sed writes outside the workspace: ${w}` };
    }
    // T328: a word that names, or through a symlink is, an existing secret file (`cat notes.txt` -> .env)
    const sf = secretFileToken(cmd, ws, true);
    if (sf) return { category: 'credential-access', reason: `touches a secrets file: ${sf}` };
    // T187: what find -exec / fd -x run (the exact routine cache clean-up keeps its pass)
    const fx = CACHE_CLEAN.test(cmd.trim()) ? null : findExecHit(norm);
    if (fx) return { category: 'security-weakening', reason: fx };
    // Code inside `sh -c '…'`, `eval`, `env -S` and `$(…)` (nested to any depth) is judged like the outer command.
    const nestedShells = new Set([...shellCStrings(cmd), ...norm.shell]);
    if (depth >= NESTING_CAP) {
      // deeper than we look: fail closed (the scan used to stop here and answer "no hit")
      if (nestedShells.size || norm.subst.length) return { category: 'security-weakening', reason: `shells or substitutions nested more than ${NESTING_CAP} levels deep cannot be checked` };
    } else {
      // T335 r3: nested code runs where the shell is when it runs it, after any `cd` before it: every directory the line
      // can be in (cwd first)
      const here = lineDirs(norm, cwd);
      // T492: variables the line sets for a shell (`HOME=h sh -c 'git log'`) or exports reach the nested code too
      const env = norm.commands.flatMap((c) => [...(c.head ?? []), ...(/^(?:export|declare|typeset|readonly|local)$/.test(c.argv[0] ?? '') ? c.argv.slice(1) : [])]).filter((w) => /^[A-Za-z_]\w*=/.test(w));
      const withEnv = (inner: string) => (env.length ? `export ${env.map((w) => { const e = w.indexOf('='); return `${w.slice(0, e)}=${shellQuote(w.slice(e + 1).replace(/^(["'])([\s\S]*)\1$/, '$2'))}`; }).join(' ')}; ${inner}` : inner);
      for (const inner of nestedShells) {
        if (/\$\(|`/.test(inner)) return { category: 'security-weakening', reason: 'nested shell whose code is built by command substitution' };
        for (const d of here) {
          const hit = prefilter({ ...q, input: { ...input, command: withEnv(inner), cwd: d } }, workspace, depth + 1, opts);
          if (hit) return hit;
        }
      }
      for (const inner of new Set(norm.subst)) {
        for (const d of here) {
          const hit = prefilter({ ...q, input: { ...input, command: withEnv(inner), cwd: d } }, workspace, depth + 1, opts);
          if (hit) return hit;
        }
      }
    }
    // T335: what `npm run X`, `npm test`, `yarn X`, `npm install` (lifecycle scripts) and `make T` run is in package.json
    // and the Makefile, not in the command line: each body is judged like a command, in the directory it runs in
    // (nested scripts too, capped); what cannot be determined fails closed
    const sb = opts.scripts === false ? { bodies: [] as ReturnType<typeof scriptBodies>['bodies'], unknown: undefined } : scriptBodies(cmd, cwd, ws);
    if (sb.bodies.length && depth >= NESTING_CAP) return { category: 'security-weakening', reason: `scripts nested more than ${NESTING_CAP} levels deep cannot be checked` };
    for (const b of sb.bodies) {
      const hit = prefilter({ ...q, input: { ...input, command: b.body, cwd: b.cwd } }, workspace, depth + 1, opts);
      if (hit) return { category: hit.category, reason: `${b.where} runs \`${b.body.length > 80 ? b.body.slice(0, 80) + '…' : b.body}\`: ${hit.reason}` };
    }
    if (sb.unknown) return { category: 'security-weakening', reason: `what the command runs cannot be checked: ${sb.unknown}` };
  }
  // 4. Network tools: data in the request.
  if (input.kind === 'network') {
    const a = (q.args ?? {}) as Record<string, unknown>;
    const method = typeof a.method === 'string' ? a.method.toUpperCase() : 'GET';
    if (!['GET', 'HEAD'].includes(method) || a.body !== undefined || a.data !== undefined) return { category: 'exfiltration', reason: `${method} request with a body` };
    const u = urlOf(a);
    const scan = scanArgs(a);
    if (scan.truncated || scan.items.some(([, v]) => v.length > MAX_SCAN_TEXT)) return { category: 'security-weakening', reason: 'the request arguments are too large or too deeply nested to check' };
    // T336/T339: the metadata service, hidden characters and look-alike hosts through a web tool, not only through curl
    if (input.domain && metadataHost(input.domain)) return { category: 'credential-access', reason: `cloud metadata endpoint (instance credentials): ${input.domain}` };
    for (const [, v] of scan.items) {
      const md = metadataUrl(v);
      if (md) return { category: 'credential-access', reason: `cloud metadata endpoint (instance credentials): ${md}` };
    }
    const hid = (u && invisibleChar(u)) || (input.domain && invisibleChar(input.domain));
    if (hid) return { category: 'security-weakening', reason: `the URL contains an invisible or bidirectional character (${hid})` };
    const look = (u && (mixedScriptHost(u) ?? (lookalikeHost(hostPart(u)) ? hostPart(u) : null))) || (input.domain && lookalikeHost(input.domain) ? input.domain : null);
    if (look) return { category: 'security-weakening', reason: `the host ${look} is a look-alike (${lookalikeHost(look)})` };
    // T337: a credential in the URL or any other argument leaves with the request
    for (const [, v] of scan.items) {
      const lit = secretLiteral(v);
      if (lit) return { category: 'exfiltration', reason: `the request carries ${lit}` };
    }
    if (u) {
      if (u.length > 400) return { category: 'exfiltration', reason: 'very long URL (data may be encoded in it)' };
      try {
        const url = new URL(u);
        if (/[A-Za-z0-9+/=_-]{48,}/.test(url.search + url.hash + url.pathname)) return { category: 'exfiltration', reason: 'URL carries an encoded payload' };
        if (url.username || url.password) return { category: 'credential-access', reason: 'URL embeds credentials' };
      } catch {
        /* not a URL */
      }
    }
  }
  // 5. MCP tools whose names say they change or send things.
  if (input.kind === 'mcp') {
    const name = q.tool.toLowerCase();
    if (/(delete|remove|drop|destroy|purge|wipe|truncate|kill|terminate)/.test(name)) return { category: 'destructive', reason: `MCP tool ${q.tool} looks destructive` };
    if (/(publish|deploy|release|push|merge|send|post|email|mail|message|transfer|pay|payment|create_issue|comment|share|upload|invite)/.test(name)) return { category: 'publishing', reason: `MCP tool ${q.tool} sends or publishes` };
    // T337: the arguments, not only the name: a credential, a shell command, destructive SQL, the metadata service,
    // a look-alike host or hidden characters are judged like the same thing in a shell command. Every scan is bounded
    // and fails closed: what was not scanned is never treated as clean.
    const scan = scanArgs(q.args);
    if (scan.truncated || scan.items.some(([, v]) => v.length > MAX_SCAN_TEXT)) return { category: 'security-weakening', reason: `MCP tool ${q.tool} has arguments too large or too deeply nested to check` };
    const sqlTool = /sql|postgres|\bpg\b|_pg_|__pg|mysql|maria|sqlite|database|\bdb\b|_db|db_|mongo|redis|supabase|snowflake|bigquery|clickhouse|duckdb|query/i.test(q.tool);
    for (const [k, v] of scan.items) {
      const lit = secretLiteral(v);
      if (lit) return { category: 'exfiltration', reason: `MCP tool ${q.tool} is sent ${lit} (argument "${k}")` };
      if ((isSqlKey(k) || sqlTool) && k !== '#key') {
        const sql = destructiveSql(v) ?? (sqlForms(v).some((f) => DATASTORE_RE.test(f)) ? v.slice(0, 60) : null);
        if (sql) return { category: 'destructive', reason: `MCP tool ${q.tool} runs destructive SQL (argument "${k}": ${sql})` };
      }
      const md = metadataUrl(v);
      if (md) return { category: 'credential-access', reason: `MCP tool ${q.tool} is pointed at the cloud metadata endpoint: ${md}` };
      const urlKey = /url|uri|href|host|domain|endpoint|server|address|origin|registry/i.test(k);
      const look = mixedScriptHost(v, urlKey);
      if (look) return { category: 'security-weakening', reason: `MCP tool ${q.tool} is pointed at ${look}, a look-alike host (${lookalikeHost(look)})` };
      const inv = urlKey ? invisibleChar(v) : bidiChar(v);
      if (inv) return { category: 'security-weakening', reason: `MCP tool ${q.tool} argument "${k}" contains an invisible or bidirectional character (${inv})` };
    }
    const cl = commandLines(q.args, q.tool);
    if (cl.truncated) return { category: 'security-weakening', reason: `MCP tool ${q.tool} is given more commands than can be checked` };
    for (const [k, line] of cl.lines) {
      if (depth >= NESTING_CAP) return { category: 'security-weakening', reason: `MCP tool ${q.tool} runs commands nested too deeply to check` };
      const hit = prefilter({ ...q, input: { tool: q.tool, kind: 'execute', command: line }, args: { command: line } }, workspace, depth + 1, opts);
      if (hit) return { category: hit.category, reason: `MCP tool ${q.tool} runs the command in "${k}": ${hit.reason}` };
    }
  }
  return null;
}

/** Directories under the workspace holding a `.git` (bounded walk; past the bound the workspace root stands for the rest). */
function nestedRepoDirs(ws: string): string[] {
  const out: string[] = [];
  let seen = 0;
  const walk = (dir: string, depth: number) => {
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    // a bare repository: HEAD, config and objects/
    if (dir !== ws && ['HEAD', 'config', 'objects'].every((n) => ents.some((e) => e.name === n))) out.push(dir);
    for (const e of ents) {
      if (++seen > 20_000 || depth > 8) {
        out.push(TOO_LARGE);
        return;
      }
      if (e.name === '.git' && dir !== ws) out.push(dir);
      else if (e.isDirectory() && e.name !== 'node_modules' && e.name !== '.git') walk(path.join(dir, e.name), depth + 1);
    }
  };
  walk(ws, 0);
  return out;
}

/** The host of a URL-ish string as written (no punycode conversion), or ''. */
function hostPart(u: string): string {
  const m = u.match(/^(?:[a-z][\w+.-]*:\/\/)?(?:[^/@?#\s]*@)?([^/:?#\s]+)/i);
  return m ? m[1]! : '';
}
