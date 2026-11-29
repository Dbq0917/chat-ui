import { v4 } from "uuid";
import type { Tree, TreeId, NewNode, TreeNode } from "./tree";

export function addSibling<T>(conv: Tree<T>, message: NewNode<T>, siblingId: TreeId): TreeId {
	if (conv.messages.length === 0) {
		throw new Error("Cannot add a sibling to an empty conversation");
	}
	if (!conv.rootMessageId) {
		throw new Error("Cannot add a sibling to a legacy conversation");
	}

	const sibling = conv.messages.find((m) => m.id === siblingId);

	if (!sibling) {
		throw new Error("The sibling message doesn't exist");
	}

	const messageId = v4();

	// A root has no ancestors, so its branch point is the root itself. Keeping
	// the sibling's (empty) ancestor list makes it another root of the tree.
	const parentId = sibling.ancestors?.length
		? sibling.ancestors[sibling.ancestors.length - 1]
		: conv.rootMessageId;
	const parent = conv.messages.find((m) => m.id === parentId);

	if (!parent) {
		throw new Error("The sibling message's parent doesn't exist");
	}

	conv.messages.push({
		...message,
		id: messageId,
		ancestors: sibling.ancestors ?? [],
		children: [],
	} as TreeNode<T>);

	if (parent.children) {
		parent.children.push(messageId);
	} else {
		parent.children = [messageId];
	}

	return messageId;
}
