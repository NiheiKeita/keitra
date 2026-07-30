import React from "react";
import { Box, Text } from "ink";

export interface InputBarProps {
  value: string;
  focused: boolean;
  statusMessage: string | null;
}

export function InputBar({ value, focused, statusMessage }: InputBarProps): React.JSX.Element {
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={focused ? "cyan" : "gray"}>
      <Text>
        {focused ? "> " : "(press i to type) "}
        {value || (focused ? "ここに命令を入力して Enter" : "")}
        {focused && <Text inverse> </Text>}
      </Text>
      {statusMessage && <Text dimColor>{statusMessage}</Text>}
    </Box>
  );
}
