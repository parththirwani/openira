export function getClientIp(req: Request): string {
  const xForwardedFor = req.headers.get('x-forwarded-for');
  if (xForwardedFor) {
    return xForwardedFor.split(',')[0].trim();
  }

  const xRealIp = req.headers.get('x-real-ip');
  if (xRealIp) return xRealIp;

  const xVercelIp = req.headers.get('x-vercel-forwarded-for');
  if (xVercelIp) return xVercelIp;

  return 'unknown-ip';
}