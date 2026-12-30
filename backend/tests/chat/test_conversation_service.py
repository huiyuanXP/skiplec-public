"""Tests for conversation service."""

from datetime import datetime


class TestConversationService:
    """Test suite for ConversationService."""

    def test_create_conversation(self):
        """Test creating a new conversation."""
        from app.chat.service import conversation_service
        from tests.conftest import create_user, delete_user

        test_username = f"test_conv_create_{int(datetime.now().timestamp())}"

        try:
            create_user(test_username, "testpassword123")

            conversation = conversation_service.create_conversation(clerk_user_id=f"clerk_{test_username}", title="Test Conversation")

            assert conversation is not None
            assert conversation.clerk_user_id == f"clerk_{test_username}"
            assert conversation.title == "Test Conversation"
            assert conversation.id is not None
            assert conversation.created_at is not None
        finally:
            try:
                delete_user(test_username)
            except Exception:
                pass

    def test_create_conversation_with_note_id(self):
        """Test creating a conversation with associated note."""
        from app.chat.service import conversation_service
        from tests.conftest import create_user, delete_user

        test_username = f"test_conv_note_{int(datetime.now().timestamp())}"

        try:
            create_user(test_username, "testpassword123")

            conversation = conversation_service.create_conversation(
                clerk_user_id=f"clerk_{test_username}", title="Note Chat", note_id="note-123"
            )

            assert conversation is not None
            assert conversation.note_id == "note-123"
        finally:
            try:
                delete_user(test_username)
            except Exception:
                pass

    def test_get_conversation_found(self):
        """Test getting an existing conversation."""
        from app.chat.service import conversation_service
        from tests.conftest import create_user, delete_user

        test_username = f"test_conv_get_{int(datetime.now().timestamp())}"

        try:
            create_user(test_username, "testpassword123")

            # Create a conversation first
            created = conversation_service.create_conversation(clerk_user_id=f"clerk_{test_username}", title="Test Get")

            # Get the conversation
            found = conversation_service.get_conversation(created.id, f"clerk_{test_username}")

            assert found is not None
            assert found.id == created.id
            assert found.title == "Test Get"
        finally:
            try:
                delete_user(test_username)
            except Exception:
                pass

    def test_get_conversation_not_found(self):
        """Test getting a non-existent conversation."""
        from app.chat.service import conversation_service

        result = conversation_service.get_conversation("nonexistent-id", "clerk_anyuser")
        assert result is None

    def test_get_conversation_wrong_user(self):
        """Test getting conversation of different user returns None."""
        from app.chat.service import conversation_service
        from tests.conftest import create_user, delete_user

        test_username = f"test_conv_wrong_{int(datetime.now().timestamp())}"

        try:
            create_user(test_username, "testpassword123")

            # Create a conversation
            created = conversation_service.create_conversation(clerk_user_id=f"clerk_{test_username}", title="Test Wrong User")

            # Try to get with different user
            found = conversation_service.get_conversation(created.id, "clerk_different_user")

            assert found is None
        finally:
            try:
                delete_user(test_username)
            except Exception:
                pass

    def test_list_conversations(self):
        """Test listing all conversations for a user."""
        from app.chat.service import conversation_service
        from tests.conftest import create_user, delete_user

        test_username = f"test_conv_list_{int(datetime.now().timestamp())}"

        try:
            create_user(test_username, "testpassword123")

            # Create multiple conversations
            conversation_service.create_conversation(f"clerk_{test_username}", "Conv 1")
            conversation_service.create_conversation(f"clerk_{test_username}", "Conv 2")
            conversation_service.create_conversation(f"clerk_{test_username}", "Conv 3")

            # List all
            conversations = conversation_service.list_conversations(f"clerk_{test_username}")

            assert len(conversations) >= 3
        finally:
            try:
                delete_user(test_username)
            except Exception:
                pass

    def test_list_conversations_with_limit(self):
        """Test listing conversations with limit."""
        from app.chat.service import conversation_service
        from tests.conftest import create_user, delete_user

        test_username = f"test_conv_limit_{int(datetime.now().timestamp())}"

        try:
            create_user(test_username, "testpassword123")

            # Create multiple conversations
            for i in range(5):
                conversation_service.create_conversation(f"clerk_{test_username}", f"Conv {i}")

            # List with limit
            conversations = conversation_service.list_conversations(f"clerk_{test_username}", limit=2)

            assert len(conversations) == 2
        finally:
            try:
                delete_user(test_username)
            except Exception:
                pass

    def test_update_title(self):
        """Test updating conversation title."""
        from app.chat.service import conversation_service
        from tests.conftest import create_user, delete_user

        test_username = f"test_conv_title_{int(datetime.now().timestamp())}"

        try:
            create_user(test_username, "testpassword123")

            # Create a conversation
            created = conversation_service.create_conversation(f"clerk_{test_username}", "Original Title")

            # Update title
            updated = conversation_service.update_title(created.id, f"clerk_{test_username}", "New Title")

            assert updated is not None
            assert updated.title == "New Title"
        finally:
            try:
                delete_user(test_username)
            except Exception:
                pass

    def test_update_title_not_found(self):
        """Test updating title of non-existent conversation."""
        from app.chat.service import conversation_service

        result = conversation_service.update_title("nonexistent-id", "clerk_anyuser", "New Title")
        assert result is None

    def test_update_title_truncates_long_title(self):
        """Test that long titles are truncated."""
        from app.chat.service import conversation_service
        from tests.conftest import create_user, delete_user

        test_username = f"test_conv_long_{int(datetime.now().timestamp())}"

        try:
            create_user(test_username, "testpassword123")

            # Create a conversation
            created = conversation_service.create_conversation(f"clerk_{test_username}", "Short Title")

            # Update with very long title (>256 chars)
            long_title = "A" * 500
            updated = conversation_service.update_title(created.id, f"clerk_{test_username}", long_title)

            assert updated is not None
            assert len(updated.title) == 256
        finally:
            try:
                delete_user(test_username)
            except Exception:
                pass

    def test_add_message(self):
        """Test adding a message to a conversation."""
        from app.chat.service import conversation_service
        from tests.conftest import create_user, delete_user

        test_username = f"test_conv_msg_{int(datetime.now().timestamp())}"

        try:
            create_user(test_username, "testpassword123")

            # Create a conversation
            conv = conversation_service.create_conversation(f"clerk_{test_username}", "Message Test")

            # Add a message
            message = conversation_service.add_message(
                conversation_id=conv.id, clerk_user_id=f"clerk_{test_username}", role="user", content="Hello, world!"
            )

            assert message is not None
            assert message.role == "user"
            assert message.content == "Hello, world!"
            assert message.conversation_id == conv.id
        finally:
            try:
                delete_user(test_username)
            except Exception:
                pass

    def test_add_message_with_metadata(self):
        """Test adding a message with all optional fields."""
        from app.chat.service import conversation_service
        from tests.conftest import create_user, delete_user

        test_username = f"test_conv_meta_{int(datetime.now().timestamp())}"

        try:
            create_user(test_username, "testpassword123")

            # Create a conversation
            conv = conversation_service.create_conversation(f"clerk_{test_username}", "Metadata Test")

            # Add a message with all fields
            message = conversation_service.add_message(
                conversation_id=conv.id,
                clerk_user_id=f"clerk_{test_username}",
                role="assistant",
                content="AI response",
                model="gpt-4",
                provider="openai",
                quoted_text="some quoted text",
                metadata={"tokens": 100},
            )

            assert message is not None
            assert message.model == "gpt-4"
            assert message.provider == "openai"
            assert message.quoted_text == "some quoted text"
            assert message.extra_metadata == {"tokens": 100}
        finally:
            try:
                delete_user(test_username)
            except Exception:
                pass

    def test_get_messages(self):
        """Test getting all messages in a conversation."""
        from app.chat.service import conversation_service
        from tests.conftest import create_user, delete_user

        test_username = f"test_conv_getmsg_{int(datetime.now().timestamp())}"

        try:
            create_user(test_username, "testpassword123")

            # Create a conversation
            conv = conversation_service.create_conversation(f"clerk_{test_username}", "Get Messages Test")

            # Add multiple messages
            conversation_service.add_message(conv.id, f"clerk_{test_username}", "user", "Message 1")
            conversation_service.add_message(conv.id, f"clerk_{test_username}", "assistant", "Message 2")
            conversation_service.add_message(conv.id, f"clerk_{test_username}", "user", "Message 3")

            # Get messages
            messages = conversation_service.get_messages(conv.id, f"clerk_{test_username}")

            assert len(messages) == 3
            assert messages[0].content == "Message 1"
            assert messages[1].content == "Message 2"
            assert messages[2].content == "Message 3"
        finally:
            try:
                delete_user(test_username)
            except Exception:
                pass

    def test_get_messages_with_limit(self):
        """Test getting messages with limit."""
        from app.chat.service import conversation_service
        from tests.conftest import create_user, delete_user

        test_username = f"test_conv_msglim_{int(datetime.now().timestamp())}"

        try:
            create_user(test_username, "testpassword123")

            # Create a conversation
            conv = conversation_service.create_conversation(f"clerk_{test_username}", "Limit Messages Test")

            # Add multiple messages
            for i in range(5):
                conversation_service.add_message(conv.id, f"clerk_{test_username}", "user", f"Message {i}")

            # Get with limit
            messages = conversation_service.get_messages(conv.id, f"clerk_{test_username}", limit=2)

            assert len(messages) == 2
        finally:
            try:
                delete_user(test_username)
            except Exception:
                pass

    def test_get_message_count(self):
        """Test getting message count."""
        from app.chat.service import conversation_service
        from tests.conftest import create_user, delete_user

        test_username = f"test_conv_count_{int(datetime.now().timestamp())}"

        try:
            create_user(test_username, "testpassword123")

            # Create a conversation
            conv = conversation_service.create_conversation(f"clerk_{test_username}", "Count Test")

            # Add messages
            conversation_service.add_message(conv.id, f"clerk_{test_username}", "user", "Msg 1")
            conversation_service.add_message(conv.id, f"clerk_{test_username}", "assistant", "Msg 2")

            # Get count
            count = conversation_service.get_message_count(conv.id, f"clerk_{test_username}")

            assert count == 2
        finally:
            try:
                delete_user(test_username)
            except Exception:
                pass

    def test_is_first_user_message_true(self):
        """Test is_first_user_message when no user messages exist."""
        from app.chat.service import conversation_service
        from tests.conftest import create_user, delete_user

        test_username = f"test_conv_first_{int(datetime.now().timestamp())}"

        try:
            create_user(test_username, "testpassword123")

            # Create a conversation
            conv = conversation_service.create_conversation(f"clerk_{test_username}", "First Message Test")

            # Check before adding any messages
            result = conversation_service.is_first_user_message(conv.id, f"clerk_{test_username}")
            assert result is True
        finally:
            try:
                delete_user(test_username)
            except Exception:
                pass

    def test_is_first_user_message_false(self):
        """Test is_first_user_message when user message exists."""
        from app.chat.service import conversation_service
        from tests.conftest import create_user, delete_user

        test_username = f"test_conv_notfirst_{int(datetime.now().timestamp())}"

        try:
            create_user(test_username, "testpassword123")

            # Create a conversation
            conv = conversation_service.create_conversation(f"clerk_{test_username}", "Not First Test")

            # Add a user message
            conversation_service.add_message(conv.id, f"clerk_{test_username}", "user", "Hello")

            # Check after adding user message
            result = conversation_service.is_first_user_message(conv.id, f"clerk_{test_username}")
            assert result is False
        finally:
            try:
                delete_user(test_username)
            except Exception:
                pass

    def test_is_first_user_message_with_assistant_only(self):
        """Test is_first_user_message when only assistant messages exist."""
        from app.chat.service import conversation_service
        from tests.conftest import create_user, delete_user

        test_username = f"test_conv_assist_{int(datetime.now().timestamp())}"

        try:
            create_user(test_username, "testpassword123")

            # Create a conversation
            conv = conversation_service.create_conversation(f"clerk_{test_username}", "Assistant Only Test")

            # Add only assistant message
            conversation_service.add_message(conv.id, f"clerk_{test_username}", "assistant", "Welcome!")

            # Should still be true (no user messages)
            result = conversation_service.is_first_user_message(conv.id, f"clerk_{test_username}")
            assert result is True
        finally:
            try:
                delete_user(test_username)
            except Exception:
                pass
