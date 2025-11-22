/**
 * Tool Confirmation Card
 *
 * Displays a confirmation dialog for tools that require human approval
 * Based on agents-starter pattern
 */

import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Check, X } from 'lucide-react';
import { APPROVAL } from '@/lib/agent-constants';

export interface ToolConfirmationCardProps {
  toolName: string;
  toolCallId: string;
  input: any;
  onConfirm: (toolCallId: string, result: string) => void;
}

export function ToolConfirmationCard({
  toolName,
  toolCallId,
  input,
  onConfirm
}: ToolConfirmationCardProps) {
  const handleApprove = () => {
    onConfirm(toolCallId, APPROVAL.YES);
  };

  const handleDeny = () => {
    onConfirm(toolCallId, APPROVAL.NO);
  };

  // Format tool name for display
  const displayName = toolName
    .replace(/([A-Z])/g, ' $1')
    .replace(/^./, (str) => str.toUpperCase())
    .trim();

  return (
    <Card className="p-4 border-amber-500 bg-amber-50 dark:bg-amber-950/20">
      <div className="space-y-3">
        <div className="flex items-start justify-between">
          <div>
            <h4 className="font-semibold text-amber-900 dark:text-amber-100">
              Tool Confirmation Required
            </h4>
            <p className="text-sm text-amber-700 dark:text-amber-300 mt-1">
              The assistant wants to use: <strong>{displayName}</strong>
            </p>
          </div>
        </div>

        {/* Display tool parameters */}
        {input && Object.keys(input).length > 0 && (
          <div className="bg-white dark:bg-gray-900 rounded-md p-3 text-xs">
            <p className="font-mono text-gray-700 dark:text-gray-300">
              {JSON.stringify(input, null, 2)}
            </p>
          </div>
        )}

        {/* Confirmation buttons */}
        <div className="flex gap-2">
          <Button
            onClick={handleApprove}
            size="sm"
            className="flex-1"
            variant="default"
          >
            <Check className="w-4 h-4 mr-2" />
            Approve
          </Button>
          <Button
            onClick={handleDeny}
            size="sm"
            className="flex-1"
            variant="outline"
          >
            <X className="w-4 h-4 mr-2" />
            Deny
          </Button>
        </div>
      </div>
    </Card>
  );
}
