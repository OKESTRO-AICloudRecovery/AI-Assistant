import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Docker 이미지 크기 최소화를 위한 standalone 출력.
  // 빌드 결과가 .next/standalone 으로 떨어지고 Dockerfile 의 runner stage 가 이걸 그대로 복사한다.
  output: "standalone",
};

export default nextConfig;
