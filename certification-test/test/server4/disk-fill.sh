#!/usr/bin/env bash
# disk-fill.sh — 디스크 포화 장애 주입 (시험용 서버4 에서 sm 계정으로 실행).
#
#   검증 전용 파일시스템(/mnt/certdisk — SETUP.md 서버4 준비 절차로 만든 2GB loop ext4)에만
#   더미 파일(cert_fill_NNN.dat)을 목표 사용률(기본 92%)까지 써서 DiskAlmostFull(85% 초과 2분)을 유발한다.
#   노드 루트 파일시스템에는 쓰지 않는다. 더미 파일 소유자는 실행 계정(sm)이므로
#   해결책(조치 모듈 SAM, sm 계정)이 sudo 없이 rm -f 로 지울 수 있다.
#
#   사용: ./disk-fill.sh            # 채우기
#         ./disk-fill.sh --check    # 안전장치 · 현재 사용률만 확인 (쓰지 않음)
#   환경변수: CERTDISK_MOUNT (기본 /mnt/certdisk), TARGET_PCT (기본 92)
set -euo pipefail

MOUNT="${CERTDISK_MOUNT:-/mnt/certdisk}"
TARGET_PCT="${TARGET_PCT:-92}"
CHUNK_MIB=64
MAX_FS_GIB=16

die() { echo "✘ $*" >&2; exit 1; }
usage_pct() { df -P "$MOUNT" | awk 'NR==2 {gsub(/%/, "", $5); print $5}'; }
dummy_count() { find "$MOUNT" -maxdepth 1 -name 'cert_fill_*.dat' | wc -l | tr -d ' '; }

# ── 안전장치: 검증 전용 파일시스템에만 쓴다 ─────────────────────────────────
[ -d "$MOUNT" ] || die "$MOUNT 이 없습니다 — SETUP.md 서버4 준비 절차를 먼저 수행하세요"
mountpoint -q "$MOUNT" || die "$MOUNT 에 파일시스템이 마운트되어 있지 않습니다 (sudo mount -a 로 확인)"
[ -f "$MOUNT/.certdisk" ] || die "$MOUNT/.certdisk 마커가 없습니다 — 검증용 파일시스템이 아니므로 중단"
[ "$(stat -c %d "$MOUNT")" != "$(stat -c %d /)" ] || die "$MOUNT 이 루트 파일시스템과 같습니다 — 중단"
TOTAL_KB=$(df -P "$MOUNT" | awk 'NR==2 {print $2}')
[ "$TOTAL_KB" -le $((MAX_FS_GIB * 1024 * 1024)) ] || die "$MOUNT 용량이 ${MAX_FS_GIB}GiB 를 넘습니다 — 검증용이 아닐 수 있어 중단"
[ -w "$MOUNT" ] || die "$MOUNT 에 쓰기 권한이 없습니다 (sudo chown $(id -un): $MOUNT)"

if [ "${1:-}" = "--check" ]; then
  echo "✔ 안전장치 통과 — $MOUNT (검증용 파일시스템, 실행 계정 $(id -un))"
  echo "  현재 사용률 $(usage_pct)% / 목표 ${TARGET_PCT}% / 더미 파일 $(dummy_count)개"
  df -h "$MOUNT" | sed 's/^/  /'
  exit 0
fi

echo "▶ 디스크 포화 장애 주입: $MOUNT → 목표 사용률 ${TARGET_PCT}%"
echo "  주입 시각: $(date '+%Y-%m-%d %H:%M:%S %Z') (UTC $(date -u '+%H:%M:%S'))"

# 이미 남아 있는 더미 파일이 있으면 그 다음 번호부터 만든다.
i=0
for f in "$MOUNT"/cert_fill_*.dat; do
  [ -e "$f" ] || continue
  k="${f##*cert_fill_}"; k="${k%.dat}"
  [[ "$k" =~ ^[0-9]+$ ]] || continue
  [ $((10#$k)) -gt "$i" ] && i=$((10#$k))
done

n=0
while [ "$(usage_pct)" -lt "$TARGET_PCT" ]; do
  i=$((i + 1)); n=$((n + 1))
  F="$MOUNT/cert_fill_$(printf '%03d' "$i").dat"
  # 목표까지 남은 양(+1MiB 여유)만큼만 쓴다 — 한 파일은 최대 CHUNK_MIB.
  read -r TOTAL_KB USED_KB < <(df -P "$MOUNT" | awk 'NR==2 {print $2, $3}')
  NEED_MIB=$(( (TOTAL_KB * TARGET_PCT / 100 - USED_KB) / 1024 + 1 ))
  [ "$NEED_MIB" -gt "$CHUNK_MIB" ] && NEED_MIB=$CHUNK_MIB
  [ "$NEED_MIB" -lt 1 ] && NEED_MIB=1
  # fallocate 로 즉시 공간을 잡고, 안 되면 dd 로 쓴다. 공간이 다 차면 멈춘다.
  if ! fallocate -l "${NEED_MIB}M" "$F" 2>/dev/null; then
    rm -f "$F"
    if ! dd if=/dev/zero of="$F" bs=1M count="$NEED_MIB" status=none 2>/dev/null; then
      echo "  더 이상 쓸 공간이 없습니다"
      break
    fi
  fi
  chmod 0644 "$F"
  [ "$n" -gt 4096 ] && break
done
sync

echo "✔ 장애 주입 완료 — 이번에 만든 더미 파일 ${n}개, 현재 사용률 $(usage_pct)%"
df -h "$MOUNT" | sed 's/^/  /'
echo "  약 3분 뒤 관제 콘솔(WMS)에 DiskAlmostFull 알람이 표시된다 (85% 초과 상태가 2분 유지되어야 발화)"
