import { Request, Response } from 'express'
import { getRequestMeta, param } from '../../lib/controller-utils.js'
import * as GeneralManagerService from '../../services/admin/general_manager.service.js'
import { isOneGeneralManagerError, ONE_GENERAL_MANAGER_MESSAGE } from '../../services/admin/user-auth-status.service.js'

export async function getAllGeneralManagers(req: Request, res: Response) {
  try {
    const data = await GeneralManagerService.getAllGeneralManagers()
    res.status(200).json({ status: 'success', data })
  } catch (error: any) {
    res.status(500).json({ status: 'error', message: error.message })
  }
}

export async function getGeneralManagerById(req: Request, res: Response) {
  try {
    const data = await GeneralManagerService.getGeneralManagerById(param(req.params.id))
    res.status(200).json({ status: 'success', data })
  } catch (error: any) {
    const status = error.message === 'General Manager not found' ? 404 : 500
    res.status(status).json({ status: 'error', message: error.message })
  }
}

export async function createGeneralManager(req: Request, res: Response) {
  try {
    const { userId } = getRequestMeta(req)
    const data = await GeneralManagerService.createGeneralManager(req.body, userId)
    res.status(201).json({ status: 'success', data })
  } catch (error: any) {
    if (isOneGeneralManagerError(error)) {
      return res.status(409).json({ status: 'error', message: ONE_GENERAL_MANAGER_MESSAGE })
    }
    res.status(500).json({ status: 'error', message: error.message })
  }
}

export async function updateGeneralManager(req: Request, res: Response) {
  try {
    const { userId } = getRequestMeta(req)
    const data = await GeneralManagerService.updateGeneralManager(param(req.params.id), req.body, userId)
    res.status(200).json({ status: 'success', data })
  } catch (error: any) {
    res.status(500).json({ status: 'error', message: error.message })
  }
}

export async function deleteGeneralManager(req: Request, res: Response) {
  try {
    const { userId } = getRequestMeta(req)
    await GeneralManagerService.deleteGeneralManager(param(req.params.id), userId)
    res.status(200).json({ status: 'success', message: 'General Manager archived successfully' })
  } catch (error: any) {
    // Standing in as IT Administrator: refused until the new one confirms.
    res.status(error?.code === 'STANDIN_LOCKED' ? 409 : 500).json({ status: 'error', code: error?.code, message: error.message })
  }
}

export async function deactivateGeneralManager(req: Request, res: Response) {
  try {
    const { userId } = getRequestMeta(req)
    const data = await GeneralManagerService.deactivateGeneralManager(param(req.params.id), userId, req.body.reason, req.body.notify === true)
    res.status(200).json({ status: 'success', message: 'General Manager deactivated', data })
  } catch (error: any) {
    const status = error?.code === 'STANDIN_LOCKED' ? 409
      : error.message.includes('not found') ? 404
      : error.message.includes('already') ? 409
      : 500
    res.status(status).json({ status: 'error', message: error.message })
  }
}

export async function activateGeneralManager(req: Request, res: Response) {
  try {
    const { userId } = getRequestMeta(req)
    const data = await GeneralManagerService.activateGeneralManager(param(req.params.id), userId)
    res.status(200).json({ status: 'success', message: 'General Manager activated', data })
  } catch (error: any) {
    const status = error.message.includes('not found') ? 404
      : error.message.includes('already') ? 409
      : 500
    res.status(status).json({ status: 'error', message: error.message })
  }
}