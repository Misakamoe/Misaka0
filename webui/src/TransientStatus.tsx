import { useEffect, useState, type CSSProperties } from 'react';

export function TransientStatus({ children, delay = 5000, style }: {
  children: string;
  delay?: number;
  style?: CSSProperties;
}) {
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    setVisible(true);
    const timer = window.setTimeout(() => setVisible(false), delay);
    return () => window.clearTimeout(timer);
  }, [children, delay]);
  return visible ? <p role="status" className="notice" style={style}>{children}</p> : null;
}
