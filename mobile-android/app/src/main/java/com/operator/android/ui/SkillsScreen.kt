package com.operator.android.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Menu
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.operator.android.data.OperatorRepository
import com.operator.android.data.SkillItem
import com.operator.android.data.approveSkillCandidate
import com.operator.android.data.fetchSkills
import com.operator.android.data.rejectSkillCandidate
import kotlinx.coroutines.launch

/** Filters skills client-side by name, description, source, category, or tags. */
internal fun filterSkills(skills: List<SkillItem>, query: String): List<SkillItem> {
  val needle = query.trim().lowercase()
  if (needle.isEmpty()) return skills
  return skills.filter { skill ->
    skill.name.lowercase().contains(needle) ||
      skill.description.lowercase().contains(needle) ||
      skill.source.lowercase().contains(needle) ||
      skill.category.lowercase().contains(needle) ||
      skill.tags.any { it.lowercase().contains(needle) }
  }
}

/** Stateless Skills UI used by [SkillsScreen] and Roborazzi screenshot tests. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SkillsScreenContent(
  skills: List<SkillItem>,
  loading: Boolean,
  error: String?,
  onOpenDrawer: () -> Unit,
  onRefresh: () -> Unit,
  contentPadding: PaddingValues = PaddingValues(0.dp),
  initialQuery: String = "",
  initialSelectedSkill: SkillItem? = null,
  onApproveSkill: ((SkillItem) -> Unit)? = null,
  onRejectSkill: ((SkillItem) -> Unit)? = null,
  actionBusy: Boolean = false
) {
  var query by remember(initialQuery) { mutableStateOf(initialQuery) }
  var selectedSkill by remember(initialSelectedSkill) { mutableStateOf(initialSelectedSkill) }
  val filtered = remember(skills, query) { filterSkills(skills, query) }

  Column(
    Modifier
      .fillMaxSize()
      .background(OperatorPalette.Background)
      .padding(contentPadding)
  ) {
    Row(
      Modifier
        .fillMaxWidth()
        .padding(horizontal = 4.dp, vertical = 6.dp),
      verticalAlignment = Alignment.CenterVertically
    ) {
      IconButton(onClick = onOpenDrawer, modifier = Modifier.size(48.dp)) {
        Icon(Icons.Default.Menu, contentDescription = "Open drawer", tint = OperatorPalette.TextPrimary)
      }
      Text(
        "Skills",
        style = MaterialTheme.typography.titleLarge,
        fontWeight = FontWeight.SemiBold,
        color = OperatorPalette.TextPrimary,
        modifier = Modifier.weight(1f)
      )
      IconButton(onClick = onRefresh, modifier = Modifier.size(48.dp)) {
        Icon(Icons.Default.Refresh, contentDescription = "Refresh", tint = OperatorPalette.TextSecondary)
      }
    }

    Surface(
      shape = RoundedCornerShape(12.dp),
      color = OperatorPalette.Surface,
      border = BorderStroke(1.dp, OperatorPalette.Hairline),
      modifier = Modifier
        .fillMaxWidth()
        .padding(horizontal = 16.dp, vertical = 6.dp)
    ) {
      Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
          .fillMaxWidth()
          .padding(start = 12.dp)
      ) {
        Icon(
          imageVector = Icons.Default.Search,
          contentDescription = null,
          tint = OperatorPalette.TextSecondary,
          modifier = Modifier.size(18.dp)
        )
        SearchField(
          value = query,
          onValueChange = { query = it },
          placeholder = "Search skills by name, tag, or description",
          modifier = Modifier.weight(1f)
        )
      }
    }

    error?.let {
      Text(
        it,
        color = MaterialTheme.colorScheme.error,
        style = MaterialTheme.typography.bodySmall,
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp)
      )
    }

    if (loading && skills.isEmpty()) {
      Text(
        "Loading skills…",
        color = OperatorPalette.TextSecondary,
        style = MaterialTheme.typography.bodyMedium,
        modifier = Modifier.padding(16.dp)
      )
    } else if (!loading && filtered.isEmpty()) {
      Text(
        if (query.isBlank()) "No skills registered yet." else "No skills match \"$query\".",
        color = OperatorPalette.TextSecondary,
        style = MaterialTheme.typography.bodyMedium,
        modifier = Modifier.padding(16.dp)
      )
    }

    LazyColumn(
      modifier = Modifier
        .weight(1f)
        .fillMaxWidth(),
      contentPadding = PaddingValues(16.dp),
      verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
      items(filtered, key = { it.id }) { skill ->
        SkillCard(
          skill = skill,
          onClick = { selectedSkill = skill }
        )
      }
    }
  }

  selectedSkill?.let { skill ->
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    ModalBottomSheet(
      onDismissRequest = { selectedSkill = null },
      sheetState = sheetState,
      containerColor = OperatorPalette.Surface,
      contentColor = OperatorPalette.TextPrimary
    ) {
      SkillDetailSheetContent(
        skill = skill,
        busy = actionBusy,
        onApprove = onApproveSkill?.let { handler ->
          {
            handler(skill)
            selectedSkill = null
          }
        },
        onReject = onRejectSkill?.let { handler ->
          {
            handler(skill)
            selectedSkill = null
          }
        },
        onClose = { selectedSkill = null }
      )
    }
  }
}

@Composable
private fun SkillCard(
  skill: SkillItem,
  onClick: () -> Unit
) {
  Surface(
    shape = RoundedCornerShape(16.dp),
    color = OperatorPalette.Surface,
    border = BorderStroke(1.dp, OperatorPalette.Hairline),
    modifier = Modifier
      .fillMaxWidth()
      .clickable(onClick = onClick)
  ) {
    Column(
      modifier = Modifier.padding(16.dp),
      verticalArrangement = Arrangement.spacedBy(8.dp)
    ) {
      Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically
      ) {
        Text(
          skill.name,
          style = MaterialTheme.typography.titleSmall,
          fontWeight = FontWeight.SemiBold,
          color = OperatorPalette.TextPrimary,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
          modifier = Modifier.weight(1f)
        )
        Spacer(Modifier.width(8.dp))
        SkillSourcePill(skill.source.ifBlank { skill.category.ifBlank { "skill" } })
      }
      if (skill.description.isNotBlank()) {
        Text(
          skill.description,
          style = MaterialTheme.typography.bodySmall,
          color = OperatorPalette.TextSecondary,
          maxLines = 3,
          overflow = TextOverflow.Ellipsis
        )
      }
      if (skill.category.isNotBlank() && !skill.category.equals(skill.source, ignoreCase = true)) {
        Text(
          skill.category,
          style = MaterialTheme.typography.labelSmall,
          color = OperatorPalette.Accent
        )
      }
    }
  }
}

@Composable
private fun SkillSourcePill(label: String) {
  val isAccent = label.equals("active", ignoreCase = true) ||
    label.equals("approved", ignoreCase = true) ||
    label.equals("flywheel", ignoreCase = true)
  Surface(
    shape = RoundedCornerShape(percent = 50),
    color = if (isAccent) OperatorPalette.AccentSoft else OperatorPalette.SurfaceHigh,
    border = BorderStroke(1.dp, if (isAccent) OperatorPalette.AccentBorder else OperatorPalette.Hairline)
  ) {
    Text(
      label,
      style = MaterialTheme.typography.labelSmall,
      color = if (isAccent) OperatorPalette.Accent else OperatorPalette.TextSecondary,
      modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
    )
  }
}

@Composable
private fun SkillDetailSheetContent(
  skill: SkillItem,
  busy: Boolean = false,
  onApprove: (() -> Unit)? = null,
  onReject: (() -> Unit)? = null,
  onClose: () -> Unit
) {
  Column(
    modifier = Modifier
      .fillMaxWidth()
      .verticalScroll(rememberScrollState())
      .padding(horizontal = 20.dp, vertical = 8.dp),
    verticalArrangement = Arrangement.spacedBy(12.dp)
  ) {
    Row(
      modifier = Modifier.fillMaxWidth(),
      verticalAlignment = Alignment.CenterVertically
    ) {
      Column(Modifier.weight(1f)) {
        Text(
          skill.name,
          style = MaterialTheme.typography.titleMedium,
          fontWeight = FontWeight.SemiBold,
          color = OperatorPalette.TextPrimary
        )
        Spacer(Modifier.height(4.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
          SkillSourcePill(skill.source.ifBlank { "skill" })
          if (skill.category.isNotBlank()) {
            SkillSourcePill(skill.category)
          }
        }
      }
      TextButton(onClick = onClose) {
        Text("Done", color = OperatorPalette.Accent)
      }
    }

    if (skill.description.isNotBlank()) {
      Text(
        skill.description,
        style = MaterialTheme.typography.bodyMedium,
        color = OperatorPalette.TextSecondary
      )
    }

    if (skill.metadata.isNotEmpty()) {
      HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)
      Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(
          "Metadata",
          style = MaterialTheme.typography.labelLarge,
          color = OperatorPalette.TextPrimary
        )
        skill.metadata.forEach { (k, v) ->
          Row(Modifier.fillMaxWidth()) {
            Text(
              k,
              style = MaterialTheme.typography.labelSmall,
              color = OperatorPalette.TextSecondary,
              modifier = Modifier.width(104.dp)
            )
            Text(
              v,
              style = MaterialTheme.typography.bodySmall,
              color = OperatorPalette.TextPrimary,
              modifier = Modifier.weight(1f)
            )
          }
        }
      }
    }

    if (skill.content.isNotBlank()) {
      HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)
      Text(
        "Instructions",
        style = MaterialTheme.typography.labelLarge,
        color = OperatorPalette.TextPrimary
      )
      Surface(
        shape = RoundedCornerShape(12.dp),
        color = OperatorPalette.Background,
        border = BorderStroke(1.dp, OperatorPalette.Hairline),
        modifier = Modifier.fillMaxWidth()
      ) {
        Text(
          skill.content,
          style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
          color = OperatorPalette.TextPrimary,
          modifier = Modifier.padding(12.dp)
        )
      }
    }

    if (skill.source.equals("pending", ignoreCase = true) && (onApprove != null || onReject != null)) {
      HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)
      Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
        verticalAlignment = Alignment.CenterVertically
      ) {
        onApprove?.let { approve ->
          Button(
            onClick = approve,
            enabled = !busy,
            colors = ButtonDefaults.buttonColors(
              containerColor = OperatorPalette.Accent,
              contentColor = OperatorPalette.OnAccent
            ),
            modifier = Modifier.weight(1f)
          ) {
            Text("Approve")
          }
        }
        onReject?.let { reject ->
          OutlinedButton(
            onClick = reject,
            enabled = !busy,
            border = BorderStroke(1.dp, OperatorPalette.Danger),
            modifier = Modifier.weight(1f)
          ) {
            Text("Reject", color = OperatorPalette.Danger)
          }
        }
      }
    }

    Spacer(Modifier.height(20.dp))
  }
}

/** Skills screen wired to GET /api/skills. */
@Composable
fun SkillsScreen(
  repository: OperatorRepository,
  onOpenDrawer: () -> Unit,
  contentPadding: PaddingValues
) {
  var skills by remember { mutableStateOf<List<SkillItem>>(emptyList()) }
  var loading by remember { mutableStateOf(true) }
  var actionBusy by remember { mutableStateOf(false) }
  var error by remember { mutableStateOf<String?>(null) }
  val scope = rememberCoroutineScope()

  fun reload() {
    loading = true
    error = null
    scope.launch {
      repository.fetchSkills()
        .onSuccess { skills = it }
        .onFailure { error = it.message ?: "Failed to load skills" }
      loading = false
    }
  }

  LaunchedEffect(Unit) { reload() }

  SkillsScreenContent(
    skills = skills,
    loading = loading,
    error = error,
    onOpenDrawer = onOpenDrawer,
    onRefresh = ::reload,
    contentPadding = contentPadding,
    actionBusy = actionBusy,
    onApproveSkill = { skill ->
      actionBusy = true
      error = null
      scope.launch {
        repository.approveSkillCandidate(skill.id)
          .onSuccess { reload() }
          .onFailure { error = it.message ?: "Failed to approve skill" }
        actionBusy = false
      }
    },
    onRejectSkill = { skill ->
      actionBusy = true
      error = null
      scope.launch {
        repository.rejectSkillCandidate(skill.id)
          .onSuccess { reload() }
          .onFailure { error = it.message ?: "Failed to reject skill" }
        actionBusy = false
      }
    }
  )
}
