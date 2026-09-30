#!/usr/bin/env bash
# disk-clean.sh — 디스크 포화 장애 정리 (시험용 서버4 에서 sm 계정으로 실행).
#
#   해결책(조치 모듈 SAM)이 더미 파일을 지우지 못했을 때를 대비해, 검증용 파일시스템(/mnt/certdisk)의
#   더미 파일(cert_fill_*.dat)만 지운다. 마커(.certdisk) 등 그 밖의 파일은 건드리지 않는다.
#   남은 더미 파일이 없으면 "해결책이 이미 삭제함"으로 알려 준다.
#
#   사용: ./disk-clean.sh
#   환경변수: CERTDISK_MOUNT (기본 /mnt/certdisk)
set -euo pipefail

MOUNT="${CERTDISK_MOUNT:-/mnt/certdisk}"

die() { echo "✘ $*" >&2; exit 1; }

# ── 안전장치: 검증 전용 파일시스템에서만 지운다 ─────────────────────────────
[ -d "$MOUNT" ] || die "$MOUNT 이 없습니다"
mountpoint -q "$MOUNT" || die "$MOUNT 에 파일시스템이 마운트되어 있지 않습니다 — 중단"
[ -f "$MOUNT/.certdisk" ] || die "$MOUNT/.certdisk 마커가 없습니다 — 검증용 파일시스템이 아니므로 중단"

shopt -s nullglob
files=("$MOUNT"/cert_fill_*.dat)

if [ "${#files[@]}" -eq 0 ]; then
  echo "✔ 정리할 더미 파일이 없습니다 — 해결책(조치 모듈)이 이미 삭제했습니다"
else
  rm -f -- "${files[@]}"
  sync
  echo "✔ 남아 있던 더미 파일 ${#files[@]}개를 삭제했습니다 (해결책이 지우지 못한 파일)"
fi
df -h "$MOUNT" | sed 's/^/  /'
echo "  사용률이 85% 아래로 내려가면 수 분 안에 알람이 해소(resolved)된다"
