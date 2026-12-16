import { type ComponentProps, forwardRef } from 'react';
import { cn } from '@/lib/utils';

/**
 * 表格基元（原生 table 语义，列宽由 table-fixed + 首行定，表头与数据行天然对齐）。
 * 行是圆角横条：底色/描边/圆角落在首末单元格上，行间靠 border-spacing 留缝。
 */

export const Table = forwardRef<HTMLTableElement, ComponentProps<'table'>>(
  ({ className, ...props }, ref) => (
    <table
      ref={ref}
      className={cn('w-full table-fixed border-separate border-spacing-y-1 text-xs', className)}
      {...props}
    />
  ),
);
Table.displayName = 'Table';

export const TableHeader = forwardRef<HTMLTableSectionElement, ComponentProps<'thead'>>(
  ({ className, ...props }, ref) => (
    <thead ref={ref} className={cn('text-10 text-neutral-600', className)} {...props} />
  ),
);
TableHeader.displayName = 'TableHeader';

export const TableBody = forwardRef<HTMLTableSectionElement, ComponentProps<'tbody'>>(
  ({ className, ...props }, ref) => <tbody ref={ref} className={className} {...props} />,
);
TableBody.displayName = 'TableBody';

export const TableRow = forwardRef<HTMLTableRowElement, ComponentProps<'tr'>>(
  ({ className, ...props }, ref) => (
    <tr
      ref={ref}
      className={cn(
        'bg-edge/[0.015]',
        '[&>td]:border-y [&>td]:border-edge/[0.06]',
        '[&>td:first-child]:rounded-l-md [&>td:first-child]:border-l',
        '[&>td:last-child]:rounded-r-md [&>td:last-child]:border-r',
        className,
      )}
      {...props}
    />
  ),
);
TableRow.displayName = 'TableRow';

export const TableHead = forwardRef<HTMLTableCellElement, ComponentProps<'th'>>(
  ({ className, ...props }, ref) => (
    <th ref={ref} className={cn('px-2 py-1 text-left font-normal', className)} {...props} />
  ),
);
TableHead.displayName = 'TableHead';

export const TableCell = forwardRef<HTMLTableCellElement, ComponentProps<'td'>>(
  ({ className, ...props }, ref) => (
    <td ref={ref} className={cn('px-2 py-1.5', className)} {...props} />
  ),
);
TableCell.displayName = 'TableCell';
