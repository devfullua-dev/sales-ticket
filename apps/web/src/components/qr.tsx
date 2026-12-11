'use client';
import QRCode from 'qrcode';
import { useEffect, useRef } from 'react';

export function Qr({ value, size = 180, label }: { value: string; size?: number; label: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (ref.current) void QRCode.toCanvas(ref.current, value, { width: size, margin: 1, errorCorrectionLevel: 'M' });
  }, [value, size]);
  return <canvas ref={ref} role="img" aria-label={label} width={size} height={size} />;
}
