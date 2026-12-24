#!/usr/bin/env bash
# One-time setup on the CFin server. Changes nothing in the running application.
#   sudo bash install.sh             install or update the tool; the first run creates the key
#   sudo bash install.sh --new-key   also replace the key (the old one stops working)
set -Eeuo pipefail
umask 077
HOST=82.146.61.4
LOGIN=cfin-deploy
HOME_DIR=/home/$LOGIN
HERE=$(cd "$(dirname "$0")" && pwd)

[ "$(id -u)" -eq 0 ] || { echo 'Запустите через sudo.'; exit 1; }
[ -f /srv/cfin/docker-compose.yml ] || { echo 'Не найден /srv/cfin/docker-compose.yml. Это точно сервер CFin?'; exit 1; }
for tool in docker git curl flock sudo ssh-keygen; do
  command -v "$tool" >/dev/null || { echo "Не хватает программы: $tool"; exit 1; }
done
docker compose version >/dev/null

if ! id "$LOGIN" >/dev/null 2>&1; then
  useradd --create-home --home-dir "$HOME_DIR" --shell /bin/sh "$LOGIN"
  usermod -p '*' "$LOGIN"   # no password; key login only
fi
install -o root -g root -m 755 "$HERE/cfin-deploy" /usr/local/sbin/cfin-deploy
install -o root -g root -m 755 "$HERE/ssh-gate" /usr/local/sbin/cfin-deploy-gate

rule=$(mktemp)
echo "$LOGIN ALL=(root) NOPASSWD: /usr/local/sbin/cfin-deploy" >"$rule"
visudo -cqf "$rule"
install -o root -g root -m 440 "$rule" /etc/sudoers.d/cfin-deploy
rm -f "$rule"

limits=$(sshd -T 2>/dev/null | grep -iE '^(allow|deny)(users|groups) ' || true)
if [ -n "$limits" ]; then
  echo 'Внимание: в настройках SSH есть список разрешённых пользователей. Возможно, туда нужно добавить cfin-deploy:'
  echo "$limits"
fi

keys=$HOME_DIR/.ssh/authorized_keys
if [ -f "$keys" ] && [ "${1:-}" != --new-key ]; then
  echo 'Готово: инструмент обновлён, прежний ключ продолжает работать.'
  exit 0
fi
# Root owns the key file, so the deploy user cannot lift its own restrictions.
install -d -o root -g root -m 755 "$HOME_DIR/.ssh"
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
ssh-keygen -q -t ed25519 -N '' -C cfin-github-deploy -f "$tmp/key"
echo "restrict,command=\"/usr/local/sbin/cfin-deploy-gate\" $(cat "$tmp/key.pub")" >"$tmp/authorized_keys"
install -o root -g root -m 644 "$tmp/authorized_keys" "$keys"

echo
echo 'Готово. Скопируйте всё между линиями в секрет CFIN_DEPLOY_KEY на GitHub.'
echo 'Больше никуда этот текст не вставляйте. На сервере он не сохраняется.'
echo '------------------------------------------------------------'
echo "$HOST $(cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub)"
cat "$tmp/key"
echo '------------------------------------------------------------'
