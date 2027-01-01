package com.operator.android

import android.app.Application
import com.operator.android.data.OperatorRepository
import com.operator.android.data.OperatorSettings

class OperatorApplication : Application() {
  lateinit var repository: OperatorRepository
    private set

  override fun onCreate() {
    super.onCreate()
    val settings = OperatorSettings(applicationContext)
    repository = OperatorRepository(settings)
  }
}