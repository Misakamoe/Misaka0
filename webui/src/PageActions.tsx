import { createContext, useContext, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

export const ToolbarTarget = createContext<HTMLDivElement | null>(null);

export function PageActions({ children }: { children: ReactNode }) {
  const target = useContext(ToolbarTarget);
  return target && createPortal(children, target);
}
