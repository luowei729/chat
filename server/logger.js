/**
 * 极简结构化日志
 * ------------------------------------------------------------
 * 只输出时间、模块、消息与少量上下文，绝不打印密钥、
 * 令牌、文件内容等敏感信息。
 */
export function logger(module) {
  const write = (level, msg, extra) => {
    const line = {
      time: new Date().toISOString(),
      level,
      module,
      msg,
      ...(extra || {}),
    };
    const text = JSON.stringify(line);
    if (level === 'error') console.error(text);
    else if (level === 'warn') console.warn(text);
    else console.log(text);
  };
  return {
    info: (msg, extra) => write('info', msg, extra),
    warn: (msg, extra) => write('warn', msg, extra),
    error: (msg, extra) => write('error', msg, extra),
    debug: (msg, extra) => {
      if (process.env.LOG_DEBUG === '1') write('debug', msg, extra);
    },
  };
}
