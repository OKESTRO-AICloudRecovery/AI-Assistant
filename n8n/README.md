# n8n - AI Assistant Workflow

WMS(Web Monitoring Service)의 알람 자동 대응을 위한 n8n 워크플로우입니다.
Claude API를 활용하여 알람 분석, 솔루션 생성, 검증을 자동화합니다.

## 구성

- `AI_Assistant_for_github.json` : n8n 워크플로우 정의 파일

## 주요 흐름

1. **AlertWebhook** : AlertManager에서 들어오는 알람을 수신
2. **CreatePrompt / RecreatePrompt** : Claude API용 프롬프트 생성
3. **AI Assistant(Solution)** : Claude를 호출하여 해결 플랜 생성
4. **WMS(Firing/Resolved)** : 플랜과 알람 상태를 WMS에 저장
5. **ApprovalWebhook** : 사용자 승인/거절 결과를 처리
6. **Solution Routing Module** : 승인된 플랜을 AAM(Auto Action Module)으로 라우팅
7. **VerificationWebhook** : 생성된 플랜의 적절성을 Claude로 검증

## 사용 방법

n8n 인스턴스에서 `AI_Assistant_for_github.json`을 import 하여 사용합니다.
Claude API 키와 WMS Bearer 토큰을 credentials에 등록해야 합니다.
