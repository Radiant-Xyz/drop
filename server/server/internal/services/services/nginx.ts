import { spawn } from "child_process";
import { Service } from "..";
import path from "path";
import { createNginxRuntimePrefix } from "./nginx-runtime";

export const NGINX_SERVICE = new Service(
  "nginx",
  () => {
    const nginxConfig = path.resolve(
      process.env.NGINX_CONFIG ?? "./build/nginx.conf",
    );
    const { prefix, cleanup } = createNginxRuntimePrefix();

    try {
      const child = spawn("nginx", ["-c", nginxConfig, "-p", prefix]);
      child.once("close", cleanup);
      child.once("error", cleanup);
      return child;
    } catch (error) {
      cleanup();
      throw error;
    }
  },
  undefined,
  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  // @ts-ignore
  async () => await $fetch(`http://127.0.0.1:8080/`),
);
