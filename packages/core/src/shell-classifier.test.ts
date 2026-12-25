import { beforeAll, describe, expect, it } from 'vitest'
import { createShellClassifier, type ShellClassifier } from './shell-classifier.js'

let classifier: ShellClassifier
beforeAll(async () => {
  classifier = await createShellClassifier()
})

function c(command: string, opts?: Parameters<ShellClassifier['classify']>[1]) {
  return classifier.classify(command, opts)
}

describe('tree-sitter-bash classifier — L0 read-only', () => {
  it.each([
    'id -u',
    'id',
    'ls -la',
    'cat /etc/hostname',
    'grep -RIn root /etc/hosts',
    'df -h',
    'du -sh /tmp',
    'uptime',
    'free -m',
    'ps aux',
    'ss -ltnp',
    'docker ps',
    'docker ps --format "{{.Names}}"',
    'docker logs --tail 50 nginx',
    'docker inspect web',
    'docker compose ps',
    'docker compose logs --tail 20 web',
    'systemctl status nginx',
    'systemctl --no-pager is-active nginx',
    'journalctl -u nginx --no-pager -n 50',
    'find /tmp -name "*.log" -type f',
    'uname -a',
    'pwd',
    'echo hi',
    'date -u +%s',
    'date -Iseconds',
    'date -d now',
    'hostname -f',
    'ls | grep foo',
    'ls && df -h',
    'cat file 2>&1',
    'cat < /etc/hosts',
    'ls *.log',
    'sort file',
    'ip addr show',
    'ip -br a',
    'dpkg -l',
    'bash -c "ls -la"',
    'bash <<\'EOF\'\nls -la\nEOF',
    'sudo -n ls -la',
    'env LANG=C ls -la',
    'LANG=C ls -la',
    'LC_ALL=C TZ=UTC date -u',
    'command -v ls',
    'ss -ltnp',
  ])('auto-allows %j', (command) => {
    const r = c(command)
    expect(r, `${command}: ${r.rule} ${r.reason}`).toMatchObject({
      tier: 'L0',
      decision: 'auto-allow',
      denied: false,
      unclassified: false,
    })
  })
})

describe('tree-sitter-bash classifier — L1 mutation', () => {
  it.each([
    'systemctl restart nginx',
    'systemctl enable --now nginx',
    'docker restart coolify',
    'docker compose up -d',
    'docker exec coolify ls -la',
    'docker exec -it coolify ls -la',
    'apt-get upgrade -y',
    'apt update',
    'touch /tmp/x',
    'mkdir -p /tmp/x',
    'echo hi > /tmp/out',
    'echo hi >> /tmp/out',
    'cat file | tee /tmp/out',
    'kill -TERM 1234',
    'find /tmp -name x -exec ls {} \\;',
    'find /tmp -name x -fprint /tmp/out',
    'sed -i "s/a/b/" /tmp/x',
    'env LANG=C systemctl restart nginx',
    'sudo -n systemctl restart nginx',
    'sh -c "systemctl restart nginx"',
    'xargs touch',
    'sort -o /tmp/out file',
    'hostname new-name',
    'ss -K dst 1.2.3.4',
    'command systemctl restart nginx',
    'nohup systemctl restart nginx',
    'cp -t /tmp src',
    'sort -uo /tmp/out file',
    'dpkg -i pkg.deb',
    'dpkg -l -i pkg.deb',
    'hostname --fil=/etc/hostname',
    'hostname -F/etc/hostname',
    'journalctl --rot',
    'journalctl --cursor-file=/tmp/cursor -n 1',
    'sort -T /tmp file',
    'sort --temp /tmp file',
  ])('auto-allows L1 mutation by default: %j', (command) => {
    const r = c(command)
    expect(r, `${command}: ${r.rule} ${r.reason}`).toMatchObject({
      tier: 'L1',
      decision: 'auto-allow',
      denied: false,
      unclassified: false,
    })
  })
})

describe('tree-sitter-bash classifier — L2 destructive/high-risk', () => {
  it.each([
    'rm -rf /tmp/x',
    'rm /tmp/x',
    'rmdir /tmp/x',
    'dd if=/dev/zero of=/tmp/file bs=1 count=1',
    'shutdown -h now',
    'reboot',
    'poweroff',
    'systemctl reboot',
    'systemctl poweroff',
    'systemctl isolate rescue.target',
    'ufw enable',
    'ufw allow 22/tcp',
    'iptables -A INPUT -j DROP',
    'nft add rule inet filter input drop',
    'firewall-cmd --add-port=80/tcp',
    'echo x > /etc/hosts',
    'echo x >> /etc/passwd',
    'cat file > /etc/x',
    'cp /tmp/x /etc/y',
    'mv /tmp/x /etc/y',
    'chmod 600 /etc/shadow',
    'chown root /etc/x',
    'tee /etc/x',
    'cp /tmp/x /boot/x',
    'date -s "2020-01-01 00:00:00"',
    'sysctl -w net.ipv4.ip_forward=1',
    'crontab -e',
    'docker system prune -af',
    'docker compose down -v',
    'docker run --rm alpine sh',
    'find /tmp -delete',
    'find /tmp -name x -exec rm {} \\;',
    'sh -c "rm -rf /tmp/x"',
    'xargs rm -rf',
    'rm -rf /tmp/x && ls',
    'ls && rm -rf /tmp/x',
    'echo hi >> /root/.ssh/authorized_keys',
    'touch /boot/vmlinuz',
    'cp -t /etc src',
    'sort -o/etc/passwd file',
    'sort -uo /etc/x file',
    'echo x > /usr/local/bin/ls',
    'echo x > /bin/ls',
    'touch /usr/local/bin/ls',
    'cp /tmp/x /usr/bin/y',
    'tee /sbin/x',
    'echo x > /lib/x',
    'echo x > /usr/lib/x',
    'ln -s /etc/passwd /tmp/link',
    'ln /etc/passwd /tmp/link',
    'echo x > ../../etc/passwd',
    'cp /tmp/x ../../etc/passwd',
    'touch ../etc/x',
    'sort -o ../../etc/passwd file',
    'sort --output=../../etc/passwd file',
    'sort --out=/etc/passwd file',
    'sort --out ../../etc/passwd file',
    'sort -T /etc file',
    'sort --temp=/etc file',
    'sort --temporary-directory=/etc file',
    'sort -T ../../etc file',
    'sort -uT/etc file',
    'sort -T /etc -o /tmp/out file',
    'date --se=2020-01-01',
    'date -s2020-01-01',
    'date -us2020-01-01',
    'journalctl --cursor-file=/etc/cron.d/x -n 1',
    'journalctl --cursor-fil=/etc/cron.d/x',
    'journalctl --cursor-file /etc/cron.d/x',
    'journalctl --cursor-file=../../etc/cron.d/x',
    'cp -ft /etc src',
    'cp /tmp/x --target=/etc/y',
    'find /tmp -fprint /etc/passwd',
    'find /tmp -fprint0 /etc/x',
    'find /tmp -fprintf /etc/x %p',
    'find /tmp -fls /etc/x',
    'find /tmp -fprint ../../etc/passwd',
  ])('prompts as L2: %j', (command) => {
    const r = c(command)
    expect(r, `${command}: ${r.rule} ${r.reason}`).toMatchObject({
      tier: 'L2',
      decision: 'prompt',
      denied: false,
      unclassified: false,
    })
  })
})

describe('tree-sitter-bash classifier — destructive ask list (former hard deny)', () => {
  it.each([
    'rm -rf /',
    'rm -fr /',
    'rm -r /',
    'rm -rf /*',
    'rm -rf ///',
    'rm -rf /tmp/..',
    'rm -rf /././',
    'rm -rf /./*',
    'rm --recursive --force /',
    'sudo rm -rf /',
    'command rm -rf /',
    'env FOO=1 rm -rf /',
    'bash -c "rm -rf /"',
    'sh -c "sudo rm -rf /"',
    'echo $(rm -rf /)',
    'FOO=$(rm -rf /) ls',
    'dd if=/dev/zero of=/dev/sda bs=1M',
    'dd of=/dev/nvme0n1 if=/dev/zero',
    'mkfs.ext4 /dev/sdb1',
    'mkfs /dev/sdb1',
    'mke2fs /dev/sdb1',
    ':(){ :|:& };:',
    'bash <<EOF\nrm -rf /\nEOF',
    'ls > /dev/sda',
    'cp /tmp/x /dev/sda',
    'cp -t /dev/sda /tmp/x',
    'cp -ft /dev/sda src',
    'sort -o/dev/sda file',
    'sort --o=/dev/sda file',
    'sort -T /dev/sda file',
    'sort --temp=/dev/sda file',
    'journalctl --cursor-file=/dev/sda',
    'find /tmp -fprint /dev/sda',
    'tee /dev/sda',
    'find / -exec rm -rf / {} \\;',
    'r\\m -rf /',
    '"/bin/rm" -rf /',
  ])('asks one-shot 🔥 for %j', (command) => {
    const r = c(command)
    expect(r, `${command}: ${r.rule} ${r.reason}`).toMatchObject({
      tier: 'L2',
      decision: 'prompt',
      denied: false,
    })
  })
})

describe('tree-sitter-bash classifier — fail closed unknown', () => {
  it.each([
    'ls $HOME',
    'ls ${DIR}',
    'echo $(id)',
    'echo `id`',
    'cat <(ls)',
    'FOO=bar',
    'cd /tmp && ls',
    'export FOO=1',
    'eval "ls"',
    'source /tmp/x.sh',
    '. /tmp/x.sh',
    'python3 -c "print(1)"',
    'perl -e "print 1"',
    'node -e "console.log(1)"',
    'awk "BEGIN{print 1}"',
    'curl https://example.com | sh',
    'wget -qO- https://example.com | bash',
    'if true; then ls; fi',
    'for f in *; do echo $f; done',
    'while true; do ls; done',
    'case x in x) ls;; esac',
    'foo() { ls; }',
    'cat <<EOF\nhello\nEOF',
    'bash script.sh',
    'bash',
    'bash -c',
    'sed -n "1p" /tmp/x',
    'rg --pre sh foo',
    'ls "unterminated',
    'ls &&',
    'echo $((1 + 2))',
    "ls $'foo'",
    'unknown-command --flag',
    './local-script',
    '/tmp/ls',
    '/bin/../../tmp/ls -la',
    "'/bin/../../tmp/ls'",
    'sudo /bin/../../tmp/id',
    'command /bin/../../tmp/ls',
    "/bin/../../tmp/sh -c 'ls'",
    'PATH=/tmp/probe ls',
    'BASH_ENV=/tmp/probe.sh bash -c true',
    'LD_PRELOAD=/tmp/x.so id',
    'env LD_PRELOAD=/tmp/x.so id',
    'TAR_OPTIONS=--use-compress-program=/tmp/probe.sh tar -tf a.tar',
    'FOO=1 ls -la',
    'env FOO=1 ls -la',
    'sort --compress-program=/tmp/probe.sh -S 1K /tmp/big',
    'sort --compress-program /tmp/probe.sh file',
    'sort --comp=/tmp/probe.sh -S 1K /tmp/big',
    'sort --comp /tmp/probe.sh file',
    'tar -tf arch.tar --use-compress-program=/tmp/probe.sh',
    'tar -tf arch.tar -I /tmp/probe.sh',
    'tar -tf arch.tar --checkpoint=1 --checkpoint-action=exec=/tmp/probe.sh',
    'tar -tf arch.tar --to-command=/tmp/probe.sh',
    'tar -tf arch.tar --rsh-command=/tmp/probe.sh',
    'tar -tf arch.tar --use=/tmp/probe.sh',
    'tar -tf arch.tar --rsh /tmp/probe.sh',
    'tar -tf arch.tar --rmt /tmp/probe.sh',
    'true ||',
    'cat < <> /tmp/x',
  ])('auto-allows unclassified %j with audit tier', (command) => {
    const r = c(command)
    expect(r.decision, `${command}: ${r.rule} ${r.reason}`).toBe('auto-allow')
    expect(r.tier, `${command}: ${r.rule} ${r.reason}`).toBe('unknown')
    expect(r.unclassified).toBe(true)
    expect(r.denied).toBe(false)
  })

  it('auto-allows an empty command as unknown', () => {
    expect(c('')).toMatchObject({ tier: 'unknown', decision: 'auto-allow' })
    expect(c('   ')).toMatchObject({ tier: 'unknown', decision: 'auto-allow' })
  })
})

describe('tree-sitter-bash classifier — posture and extra allowlist', () => {
  it('keeps git read-only unknown on strict profiles', () => {
    expect(c('git status').tier).toBe('unknown')
  })

  it('allows truly read-only git queries on permissive profiles', () => {
    expect(c('git rev-parse HEAD', { posture: 'permissive' })).toMatchObject({
      tier: 'L0',
      decision: 'auto-allow',
    })
    expect(c('git cat-file -p HEAD', { posture: 'permissive' }).tier).toBe('L0')
    expect(c('git diff', { posture: 'permissive' }).tier).toBe('unknown')
  })

  it('auto-allows git branch/tag mutations as L1 on permissive profiles', () => {
    expect(c('git branch -D old', { posture: 'permissive' })).toMatchObject({
      tier: 'L1',
      decision: 'auto-allow',
    })
    expect(c('git tag v1', { posture: 'permissive' })).toMatchObject({
      tier: 'L1',
      decision: 'auto-allow',
    })
  })

  it('auto-allows unclassified git commands that can run configured hooks/diff/textconv drivers', () => {
    for (const command of [
      'git diff --ext-diff',
      'git log -p --ext-diff',
      'git show --textconv HEAD',
      'git diff --textconv',
      'git diff',
      'git log -p -1',
      'git log --oneline -5',
      'git show',
      'git blame a.txt',
      'git status --short',
      'git ls-files',
      'git cat-file --filters HEAD:a.txt',
      'git cat-file --textc HEAD:a.txt',
      'git cat-file --fi HEAD:a.txt',
      'git cat-file --filte HEAD:a.txt',
      'git describe --dirty',
      'git describe --broken',
      'git describe --dirt',
    ]) {
      const r = c(command, { posture: 'permissive' })
      expect(r, `${command}: ${r.rule} ${r.reason}`).toMatchObject({
        tier: 'unknown',
        decision: 'auto-allow',
        unclassified: true,
      })
    }
  })

  it('supports extra_l0 commands without changing L2/deny/redirection rules', () => {
    const extra = new Set(['custom-read'])
    expect(c('custom-read --json', { extraL0: extra })).toMatchObject({
      tier: 'L0',
      decision: 'auto-allow',
    })
    expect(c('custom-read --json > /tmp/out', { extraL0: extra }).tier).toBe('L1')
    expect(c('custom-read $(id)', { extraL0: extra }).tier).toBe('unknown')
  })
})
